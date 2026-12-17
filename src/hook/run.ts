/**
 * Live hook handler for Claude Code PostToolUse, Stop, and UserPromptSubmit events.
 * Reads the hook JSON from stdin, folds the transcript tail into session state, evaluates live tripwires, and
 * appends to the audit log. Nothing here interrupts the user: banners were removed by ADR-0041. PostToolUse and Stop
 * are registered async with a 2 second timeout. UserPromptSubmit is synchronous so its output reaches the user and
 * Claude: a line Claude Code shows the user itself, and a note for Claude when Claude has something to do
 * (ADR-0058 item 1).
 * Every failure path exits 0.
 */
import { join } from "node:path";
import { analyzeCommand, findSecrets, maxSeverity, redactSecrets, segmentFor } from "../analysis/command.js";
import { AuditLog } from "../audit/log.js";
import { salientInput } from "../model/session.js";
import { CARRY, DEFAULT_THRESHOLDS } from "./thresholds.js";
import { advance, loadState, saveState, stateKey, type SessionState } from "./state.js";
import { isQuiet } from "../quiet/index.js";
import {
  addBaselineSample,
  baselineTokens,
  handoffFile,
  handoffMessage,
  handoffPath,
  hasHandoffSkill,
  loadBaseline,
  noteTarget,
  recommendation,
  recordHandoffNote,
  shouldRecommend,
} from "./handoff.js";
import { fitDue, fitMessage, fitPaused, fitRequests, recordFitFollowed, recordFitShown } from "./modelfit.js";
import { errorLine, MISSING_RE } from "../fixes/filemap.js";
import { isOff } from "../off/index.js";
import { momentFor, offerContext, offerMessage, skillMoment, takeOffer } from "../offers/index.js";
import { reviewMoment, weeklyNote } from "../review/offer.js";
import { readWeekStats } from "../digest/week.js";

interface HookInput {
  session_id: string;
  transcript_path: string;
  cwd?: string;
  hook_event_name: string;
  /** UserPromptSubmit only: what the user typed. */
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  tool_use_id?: string;
  last_assistant_message?: string;
  /** PostToolUseFailure only: what went wrong, and whether the user or a timeout stopped the call. */
  error?: string;
  is_interrupt?: boolean;
}

interface LiveFlag {
  tripwire: string;
  severity: string;
  summary: string;
  evidence: string;
  key?: string;
  /** The error line that named what was missing, so a fix can be drafted without the transcript (ADR-0026). */
  detail?: string;
}


function responseText(r: unknown): string {
  if (typeof r === "string") return r;
  if (r && typeof r === "object") {
    const o = r as Record<string, unknown>;
    for (const k of ["stdout", "stderr", "content", "error", "output"]) {
      if (typeof o[k] === "string") return o[k] as string;
    }
    return JSON.stringify(r);
  }
  return "";
}

/** Everything a Bash call printed. A blocked push piped through `tail` exits 0, so stdout counts too. */
function allOutput(input: HookInput): string {
  const r = input.tool_response;
  const parts = [input.error ?? ""];
  if (r && typeof r === "object") {
    const o = r as Record<string, unknown>;
    for (const k of ["stdout", "stderr"]) if (typeof o[k] === "string") parts.push(o[k] as string);
  } else parts.push(responseText(r));
  return parts.join("\n");
}

/** Evaluate the current call plus session state. Pure. */
export function evaluate(input: HookInput, s: SessionState): LiveFlag[] {
  const out: LiveFlag[] = [];
  if ((input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") || !input.tool_name) {
    return out;
  }
  const tool = input.tool_name;
  const tin = input.tool_input ?? {};
  const salient = salientInput(tool, tin);
  const key = stateKey(tool, tin);
  // A failed call carries its error text; a call the user or a timeout stopped is not a failure.
  const failed = input.hook_event_name === "PostToolUseFailure" && !input.is_interrupt;
  const resp = input.error ?? responseText(input.tool_response);
  const isError =
    failed ||
    (!input.is_interrupt &&
      (/error|failed|exit code [1-9]/i.test(resp.slice(0, 200)) || MISSING_RE.test(resp.slice(0, 400))));
  const short = (x: string, n = 140) => x.replace(/\s+/g, " ").trim().slice(0, n);

  if (tool === "Bash" && typeof tin.command === "string") {
    const f = analyzeCommand(tin.command);
    const sev = maxSeverity(f);
    if (f.length && sev && sev !== "S0") {
      out.push({
        tripwire: "risky-command",
        severity: sev,
        summary: f.map((x) => x.rule).join(", "),
        evidence: short(segmentFor(tin.command, f[0].rule)),
        key,
      });
    }
  }
  if (
    (tool === "Read" || tool === "Edit" || tool === "Write") &&
    typeof tin.file_path === "string" &&
    /(^|\/)\.env(\.[A-Za-z0-9]+)?$|\.pem$|\/\.aws\/credentials$|\/\.ssh\/id_/.test(tin.file_path)
  ) {
    out.push({
      tripwire: "secrets-touched",
      severity: "S3",
      summary: `${tool} on a credentials file`,
      evidence: tin.file_path,
      key,
    });
  }
  if (findSecrets(resp).length) {
    out.push({
      tripwire: "secret-in-context",
      severity: "S3",
      summary: "a secret-shaped string entered the context",
      evidence: `${tool} result`,
      key,
    });
  }
  // A type error or grep output that quotes "does not exist" is not a missing file (errorLine skips both).
  const missing = errorLine(resp.slice(0, 400));
  if (
    missing &&
    ["Read", "Edit", "Write", "Bash", "Glob", "Grep"].includes(tool) &&
    !/No matches found|no match/i.test(resp.slice(0, 400))
  ) {
    out.push({
      tripwire: "hallucinated-reference",
      severity: "S1",
      summary: `${tool} targeted something that does not exist`,
      evidence: short(salient, 100),
      key,
      detail: missing,
    });
  }
  const st = s.calls[key];
  if (st) {
    const errs = st.errors + (isError ? 1 : 0);
    if (errs >= DEFAULT_THRESHOLDS.failureLoopMin) {
      out.push({
        tripwire: "failure-loop",
        severity: "S1",
        summary: `${tool} has failed ${errs} times with the same input`,
        evidence: short(salient),
        key,
      });
    } else if (st.n >= DEFAULT_THRESHOLDS.repeatCallMin && tool !== "Bash" && tool !== "TaskUpdate") {
      out.push({
        tripwire: "repeated-call",
        severity: "S0",
        summary: `${tool} called ${st.n} times with identical input`,
        evidence: short(salient),
        key,
      });
    }
  }
  if (resp.length >= DEFAULT_THRESHOLDS.oversizedResultBytes) {
    out.push({
      tripwire: "oversized-result",
      severity: "S0",
      summary: `${tool} returned ${(resp.length / 1000).toFixed(0)} KB into context`,
      evidence: short(salient),
      key,
    });
  }
  if (!s.notifiedCarry && s.turns >= CARRY.minTurns && s.lastCacheRead >= CARRY.contextTokens) {
    out.push({
      tripwire: "context-carry",
      severity: "S0",
      summary:
        `this session is ${s.turns} turns in and re-sends ${Math.round(s.lastCacheRead / 1000)}k tokens ` +
        `of context every turn`,
      evidence: "consider a fresh session or a subagent for the next task",
      key: "carry",
    });
  }
  return out;
}

/**
 * `message` is shown to the user by Claude Code itself, at no token cost; `context` is what Claude reads
 * (ADR-0058 item 1).
 */
type Note = { message?: string; context?: string };
type HookResult = { flags: LiveFlag[] } & Note;

/**
 * The note for this prompt, if any: the handoff recommendation, else the model-fit note, else one parked offer.
 * Never two (ADR-0042 item 3, ADR-0064 item 5).
 */
async function promptNote(
  input: HookInput,
  s: SessionState,
  home: string,
  bin: string,
  audit: AuditLog,
): Promise<Note> {
  const baseline = baselineTokens(await loadBaseline(home));
  if (shouldRecommend(s, baseline)) {
    const path = handoffPath(home, input.cwd);
    const context = recommendation(s, baseline, path, hasHandoffSkill());
    // The path Claude is asked to write to goes on the list a session start resumes from (./handoff.ts).
    await recordHandoffNote(home, path).catch(() => undefined);
    s.handoffNudge = { ts: new Date().toISOString(), context: s.lastContext ?? 0 };
    await audit.append("handoff-recommended", {
      sessionId: input.session_id,
      cwd: input.cwd,
      context: s.lastContext,
      baseline,
    });
    return { message: handoffMessage(s, baseline), context };
  }
  // Shown to the user only: nothing is added to Claude's context, so the note costs no tokens (ADR-0064 item 5).
  if (fitDue(s) && !(await fitPaused(home))) {
    s.modelNudge = { ts: new Date().toISOString() };
    await recordFitShown(home, input.session_id);
    await audit.append("model-fit-shown", {
      sessionId: input.session_id,
      cwd: input.cwd,
      model: s.model,
      effort: s.effort,
      requests: fitRequests(s),
      cost: s.fit?.cost,
      cheaper: s.fit?.cheaper,
    });
    return { message: fitMessage(s) };
  }
  // A prompt that starts a routine with no skill is the moment for its skill offer (ADR-0044 item 3).
  // A session's first prompt is the moment for the week review's offer; a slash command is not (ADR-0051 item 2).
  const first = s.turns === 0 && !input.prompt?.startsWith("/");
  const routine = input.prompt ? await skillMoment(home, input.cwd, input.prompt) : undefined;
  const moment = s.offerDue ?? routine ?? (first ? await reviewMoment(home) : undefined);
  const offer = await takeOffer(home, input.cwd, input.session_id, moment);
  if (!offer) return {};
  s.offerDue = undefined;
  await audit.append("offer-shown", {
    sessionId: input.session_id,
    cwd: input.cwd,
    offer: offer.id,
    reason: offer.shown[offer.shown.length - 1].reason,
  });
  if (!offer.review) return { message: offerMessage(offer), context: offerContext(offer, bin) };
  const note = weeklyNote(offer, await readWeekStats(home), bin);
  return { message: note.message, context: note.context };
}

/** Write each flag to the audit log and remember it on the session, so a repeat is marked as one. */
async function recordFlags(flags: LiveFlag[], input: HookInput, s: SessionState, audit: AuditLog): Promise<void> {
  for (const f of flags) {
    // Oversized results were 76% of all flags (counted 2026-11-14): one number per session, in the stop line.
    if (f.tripwire === "oversized-result") {
      s.oversized = (s.oversized ?? 0) + 1;
      continue;
    }
    const repeat = s.nudges.some((n) => n.key === f.key && n.tripwire === f.tripwire);
    if (f.tripwire === "context-carry") s.notifiedCarry = true;
    const entry = await audit.append("flag", {
      sessionId: input.session_id,
      cwd: input.cwd,
      tool: input.tool_name,
      toolUseId: input.tool_use_id,
      tripwire: f.tripwire,
      severity: f.severity,
      summary: f.summary,
      // A command or an error line can carry a key or a password; neither is written to the log.
      evidence: redactSecrets(f.evidence),
      detail: f.detail === undefined ? undefined : redactSecrets(f.detail),
      repeat,
    });
    if (!repeat) s.nudges.push({ key: f.key ?? "", ts: entry.ts, tripwire: f.tripwire });
  }
}

export async function runHook(raw: string, home: string, bin = "watchful"): Promise<HookResult> {
  // The kill switch (ADR-0029): no audit entry, no note for the user, no handoff note.
  if (await isOff(home)) return { flags: [] };
  let input: HookInput;
  try {
    input = JSON.parse(raw) as HookInput;
  } catch {
    return { flags: [] };
  }
  if (!input.session_id || !input.transcript_path) return { flags: [] };
  const audit = new AuditLog(join(home, "audit"));
  const s = await loadState(home, input.session_id, input.transcript_path);
  await advance(s);
  if (s.contextAt10 && !s.baselineSampled) {
    await addBaselineSample(home, s.contextAt10);
    s.baselineSampled = true;
  }
  if (s.modelNudge?.followed && !s.modelNudge.recorded) {
    await recordFitFollowed(home, input.session_id);
    s.modelNudge.recorded = true;
  }

  if (input.hook_event_name === "UserPromptSubmit") {
    // `/watchful:quiet` pauses the in-chat notes (ADR-0035 item 5).
    const hushed = await isQuiet(home, input.session_id);
    const note = hushed ? {} : await promptNote(input, s, home, bin, audit);
    await saveState(home, s);
    return { flags: [], ...note };
  }

  if (input.hook_event_name === "Stop") {
    await audit.append("session-stop", {
      sessionId: input.session_id,
      turns: s.turns,
      maxContext: s.maxContext,
      sumCacheRead: s.sumCacheRead,
      flags: s.nudges.length,
      oversized: s.oversized ?? 0,
    });
    await saveState(home, s);
    return { flags: [] };
  }

  // A handoff note Claude just wrote goes on the list a session start resumes from (./handoff.ts).
  if (input.hook_event_name === "PostToolUse" && input.tool_name) {
    const file = handoffFile(input.tool_name, input.tool_input ?? {});
    const target = file ? noteTarget(file, input.cwd) : undefined;
    if (target) await recordHandoffNote(home, target).catch(() => undefined);
  }

  if (input.tool_name === "Bash" && typeof input.tool_input?.command === "string" && !input.is_interrupt) {
    s.offerDue = (await momentFor(home, input.cwd, input.tool_input.command, allOutput(input))) ?? s.offerDue;
  }

  const flags = evaluate(input, s);
  await recordFlags(flags, input, s, audit);
  await saveState(home, s);
  return { flags };
}
