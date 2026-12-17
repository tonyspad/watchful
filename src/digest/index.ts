/**
 * `watchful digest`: what a reviewer reads about how the user worked with Claude (ADR-0041 items 1, 4). One
 * session or the last week: each thing the user typed, with what Claude did for it (tool calls, failures, output
 * tokens, context size, time), how Claude closed the step, and the outcome facts of `signals.ts` (checks run and
 * failed, commits, plans, questions). No model call; the text is capped by `render.ts`.
 * Reads transcripts and the audit log. Writes nothing.
 */
import { readFile } from "node:fs/promises";
import { contextOf, resultToText } from "../model/session.js";
import {
  contentBlocks,
  discoverTranscripts,
  parseTranscript,
  type TranscriptFile,
  type TranscriptRecord,
} from "../transcript/index.js";
import { auditFlags } from "../audit/log.js";
import { sessionProject } from "../util/repo.js";
import { pushTo } from "../util/text.js";
import { DAY_MS } from "../util/time.js";
import { checkFailure, isCheck, isCommit, isPush } from "./signals.js";
import { newTrace, traceTool, type SharedTrace } from "./trace.js";
import { writesHandoff } from "../hook/handoff.js";

/**
 * A session whose context peaked this high counts as heavy. One bar for the week's totals, the weekly note,
 * and what a review counts.
 */
export const HEAVY_CONTEXT = 200_000;

/**
 * One thing that started work, and the work Claude did until the next one: something the user typed, a slash
 * command, or an event nobody typed (a background task finishing, a message from another session).
 */
export interface PromptDigest {
  kind: "typed" | "command" | "event";
  at?: string;
  text: string;
  /** Length of what was typed, before any trimming. */
  chars: number;
  /** For a slash command: its name without the slash. */
  command?: string;
  /** A command Claude Code handled itself (/model, /clear), which loads no skill. */
  local?: boolean;
  calls: number;
  failed: number;
  tools: Record<string, number>;
  failedTools: Record<string, number>;
  /** Model calls made for this prompt. */
  modelCalls: number;
  outputTokens: number;
  /** Tokens the model read on the first and last call of this prompt. */
  contextStart: number;
  contextEnd: number;
  /** From the prompt to Claude's last message for it. */
  seconds: number;
  /** Time since Claude's last message, when the user came back to the session. */
  idleSeconds: number;
  interrupted: boolean;
  /** The session compacted during this prompt, at this many tokens. */
  compactedAt?: number;
  /** Claude's last message of this step, untrimmed. Empty when it wrote none. */
  closing: string;
  /** Tests, typechecks and builds run in this step, and how many of them failed. */
  checks: number;
  checksFailed: number;
  /** The first failing check's own words. */
  checkFailure?: string;
  /** The step's last check failed. */
  endedFailing: boolean;
  commits: number;
  pushes: number;
  /** Plans Claude put to the user, and times it asked the user a question. */
  plans: number;
  questions: number;
}

/** What one model did in a session, counted from the usage on each API message. */
export interface ModelUse {
  calls: number;
  read: number;
  written: number;
}

/** How the session's last test, typecheck or build ended. */
export type LastCheck = "none" | "passed" | "failed";

interface SubagentDigest {
  type: string;
  calls: number;
  outputTokens: number;
  peakContext: number;
}

export interface SessionDigest {
  sessionId: string;
  project: string;
  cwd?: string;
  start?: string;
  end?: string;
  models: string[];
  /**
   * Per model: calls made, tokens read (the context sent on each call) and tokens written. Absent on a hand-built
   * digest.
   */
  modelUse?: Record<string, ModelUse>;
  prompts: PromptDigest[];
  peakContext: number;
  compactions: number;
  /** Skills Claude loaded, by the Skill tool or a slash command, with counts. */
  skills: Record<string, number>;
  subagents: SubagentDigest[];
  flags: { tripwire: string; summary: string }[];
  lastCheck: LastCheck;
  /** False for a session another program ran (the SDK), which a review of the user's habits leaves out. */
  interactive: boolean;
  /** Commits, files named and written, messages sent (ADR-0048). Absent on a hand-built digest. */
  trace?: SharedTrace;
  /** When a handoff was written, by the handoff skill or to a file named like one (ADR-0052 item 1). */
  handoffs?: string[];
  /** When the session compacted, and whether the user typed `/compact` for it (ADR-0052 item 4). */
  compacts?: { at: string; typed: boolean }[];
}

const INTERRUPT = "[Request interrupted";

/** Records nobody typed that wake Claude up, by how their text starts. */
export const PEER_MESSAGE = "(a message from another session)";
const EVENTS: [RegExp, string][] = [
  [/^<task-notification/, "(a background task finished)"],
  [/^Another Claude session sent a message/, PEER_MESSAGE],
];
const UNPROMPTED = "(Claude worked with no new prompt)";

function newPrompt(kind: PromptDigest["kind"], text: string, at?: string): PromptDigest {
  return {
    kind,
    at,
    text,
    chars: text.length,
    calls: 0,
    failed: 0,
    tools: {},
    failedTools: {},
    modelCalls: 0,
    outputTokens: 0,
    contextStart: 0,
    contextEnd: 0,
    seconds: 0,
    idleSeconds: 0,
    interrupted: false,
    closing: "",
    checks: 0,
    checksFailed: 0,
    endedFailing: false,
    commits: 0,
    pushes: 0,
    plans: 0,
    questions: 0,
  };
}

const tag = (text: string, name: string): string | undefined =>
  new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim();

/** "/handoff pick up from x" for a slash command record; undefined for any other text. */
function commandOf(text: string): { name: string; line: string } | undefined {
  const name = tag(text, "command-name")?.replace(/^\//, "");
  if (!name) return undefined;
  const args = tag(text, "command-args");
  return { name, line: args ? `/${name} ${args}` : `/${name}` };
}

/** What a user record says: its text blocks joined, with a marker for each image. */
function userText(rec: TranscriptRecord): string {
  const parts: string[] = [];
  for (const b of contentBlocks(rec)) {
    if (b.type === "text") parts.push((b as { text: string }).text);
    else if (b.type === "image") parts.push("[image]");
  }
  return parts.join("\n").trim();
}

const secondsBetween = (from?: string, to?: string): number =>
  from && to ? Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000)) : 0;

/** Folds a transcript's records into a session digest, one record at a time. */
class Builder {
  readonly out: SessionDigest;
  private cur?: PromptDigest;
  /** Claude's last message so far, for time spent and time idle. */
  private lastReply?: string;
  private readonly outputById = new Map<string, number>();
  private readonly callPrompt = new Map<string, { prompt: PromptDigest; name: string; check: boolean }>();
  /** The id of the last check run in each step, and in the session: its result decides how things ended. */
  private readonly lastCheckOf = new Map<PromptDigest, string>();
  private lastCheck?: string;
  private readonly models = new Set<string>();
  /** Skills and slash commands seen so far, in order. */
  private readonly loaded = new Set<string>();
  private readonly trace = newTrace();

  constructor(file: TranscriptFile) {
    this.out = {
      sessionId: file.sessionId,
      project: "",
      models: [],
      prompts: [],
      peakContext: 0,
      compactions: 0,
      skills: {},
      subagents: [],
      flags: [],
      lastCheck: "none",
      interactive: true,
      trace: this.trace,
      handoffs: [],
      compacts: [],
    };
  }

  add(rec: TranscriptRecord): void {
    if (rec.isSidechain) return;
    if (rec.entrypoint?.startsWith("sdk")) this.out.interactive = false;
    this.out.cwd ??= rec.cwd;
    if (rec.timestamp) {
      this.out.start ??= rec.timestamp;
      this.out.end = rec.timestamp;
    }
    if (rec.type === "assistant") this.assistant(rec);
    else if (rec.type === "user") this.user(rec);
    else if (rec.type === "system") this.system(rec);
  }

  finish(): SessionDigest {
    this.out.models = [...this.models];
    return this.out;
  }

  private start(kind: PromptDigest["kind"], text: string, at?: string): PromptDigest {
    const p = newPrompt(kind, text, at);
    p.idleSeconds = secondsBetween(this.lastReply, at);
    this.out.prompts.push(p);
    this.cur = p;
    return p;
  }

  /** The prompt that owns the work happening now. Work that follows no prompt, or a local command, is an event. */
  private promptAt(at?: string): PromptDigest {
    return !this.cur || this.cur.local ? this.start("event", UNPROMPTED, at) : this.cur;
  }

  private assistant(rec: TranscriptRecord): void {
    const p = this.promptAt(rec.timestamp);
    const model = rec.message?.model;
    if (model && model !== "<synthetic>") this.models.add(model);
    this.usage(p, rec);
    if (rec.timestamp) {
      this.lastReply = rec.timestamp;
      p.seconds = secondsBetween(p.at, rec.timestamp);
    }
    for (const b of contentBlocks(rec)) {
      if (b.type === "text") {
        const text = (b as { text: string }).text.trim();
        if (text) p.closing = text;
      } else if (b.type === "tool_use") {
        this.toolUse(p, b as { id: string; name: string; input: unknown }, rec.timestamp);
      }
    }
  }

  private toolUse(p: PromptDigest, tu: { id: string; name: string; input: unknown }, at = ""): void {
    const input = (tu.input && typeof tu.input === "object" ? tu.input : {}) as Record<string, unknown>;
    const command = tu.name === "Bash" && typeof input.command === "string" ? input.command : "";
    const check = command !== "" && isCheck(command);
    p.calls++;
    p.tools[tu.name] = (p.tools[tu.name] ?? 0) + 1;
    this.callPrompt.set(tu.id, { prompt: p, name: tu.name, check });
    if (typeof input.skill === "string" && tu.name === "Skill") this.skill(input.skill);
    traceTool(this.trace, tu.name, input, at, this.loaded);
    if (at && writesHandoff(tu.name, input)) this.out.handoffs!.push(at);
    if (tu.name === "ExitPlanMode") p.plans++;
    if (tu.name === "AskUserQuestion") p.questions++;
    if (command && isCommit(command)) p.commits++;
    if (command && isPush(command)) p.pushes++;
    if (check) this.checkStarted(p, tu.id);
  }

  /** A check counts as passed until its result says otherwise. */
  private checkStarted(p: PromptDigest, id: string): void {
    p.checks++;
    p.endedFailing = false;
    this.lastCheckOf.set(p, id);
    this.lastCheck = id;
    this.out.lastCheck = "passed";
  }

  private checkEnded(p: PromptDigest, id: string, failure: string | undefined): void {
    if (failure) {
      p.checksFailed++;
      p.checkFailure ??= failure;
    }
    if (this.lastCheckOf.get(p) === id) p.endedFailing = failure !== undefined;
    if (this.lastCheck === id) this.out.lastCheck = failure ? "failed" : "passed";
  }

  /** One API message is stored as several records that repeat its usage: count each message once. */
  private usage(p: PromptDigest, rec: TranscriptRecord): void {
    const u = rec.message?.usage;
    const id = rec.message?.id;
    if (!u || !id) return;
    const before = this.outputById.get(id);
    const output = u.output_tokens ?? 0;
    const model = rec.message?.model;
    const use =
      model && model !== "<synthetic>"
        ? ((this.out.modelUse ??= {})[model] ??= { calls: 0, read: 0, written: 0 })
        : undefined;
    if (output > (before ?? 0)) {
      p.outputTokens += output - (before ?? 0);
      if (use) use.written += output - (before ?? 0);
      this.outputById.set(id, output);
    }
    if (before !== undefined) return;
    this.outputById.set(id, output);
    const context = contextOf(u);
    if (use) {
      use.calls++;
      use.read += context;
    }
    p.modelCalls++;
    if (!p.contextStart) p.contextStart = context;
    p.contextEnd = context;
    if (context > this.out.peakContext) this.out.peakContext = context;
  }

  private user(rec: TranscriptRecord): void {
    const blocks = contentBlocks(rec);
    let sawResult = false;
    for (const b of blocks) {
      if (b.type !== "tool_result") continue;
      sawResult = true;
      const tr = b as { tool_use_id: string; is_error?: boolean; content?: unknown };
      const call = this.callPrompt.get(tr.tool_use_id);
      if (!call) continue;
      if (call.check) {
        this.checkEnded(call.prompt, tr.tool_use_id, checkFailure(resultToText(tr.content), Boolean(tr.is_error)));
      }
      if (!tr.is_error) continue;
      call.prompt.failed++;
      call.prompt.failedTools[call.name] = (call.prompt.failedTools[call.name] ?? 0) + 1;
    }
    if (sawResult || rec.isCompactSummary) return;
    const text = userText(rec);
    if (!text) return;
    const event = EVENTS.find(([re]) => re.test(text));
    if (event) this.start("event", event[1], rec.timestamp);
    else if (rec.isMeta) return;
    else if (text.startsWith(INTERRUPT)) {
      if (this.cur) this.cur.interrupted = true;
    } else if (text.startsWith("<local-command-stdout")) {
      if (this.cur?.kind === "command") this.cur.local = true;
    } else if (text.startsWith("<")) this.command(text, rec.timestamp);
    else this.start("typed", text, rec.timestamp);
  }

  private system(rec: TranscriptRecord): void {
    if (rec.subtype === "compact_boundary") {
      const meta = rec.compactMetadata as { preTokens?: number; trigger?: string } | undefined;
      this.out.compactions++;
      if (rec.timestamp) this.out.compacts!.push({ at: rec.timestamp, typed: meta?.trigger === "manual" });
      this.promptAt(rec.timestamp).compactedAt = meta?.preTokens ?? this.out.peakContext;
    } else if (rec.subtype === "local_command" && typeof rec.content === "string") {
      this.command(rec.content, rec.timestamp, true);
    }
  }

  /** A slash command becomes a prompt. Other wrapped records (reminders, hook output) are not typed. */
  private command(text: string, at?: string, local?: boolean): void {
    const c = commandOf(text);
    if (!c) return;
    const p = this.start("command", c.line, at);
    this.loaded.add(c.name);
    if (at && writesHandoff("Skill", { skill: c.name })) this.out.handoffs!.push(at);
    p.command = c.name;
    if (local) p.local = true;
  }

  private skill(name: string): void {
    this.loaded.add(name);
    this.out.skills[name] = (this.out.skills[name] ?? 0) + 1;
  }
}

/** A subagent's own transcript: what it cost, which the main transcript does not record. */
async function subagentDigest(file: TranscriptFile): Promise<SubagentDigest> {
  const out: SubagentDigest = { type: "agent", calls: 0, outputTokens: 0, peakContext: 0 };
  const outputById = new Map<string, number>();
  for await (const rec of parseTranscript(file.path)) {
    if (rec.type !== "assistant") continue;
    out.calls += contentBlocks(rec).filter((b) => b.type === "tool_use").length;
    const id = rec.message?.id;
    const u = rec.message?.usage;
    if (!id || !u) continue;
    outputById.set(id, Math.max(outputById.get(id) ?? 0, u.output_tokens ?? 0));
    out.peakContext = Math.max(out.peakContext, contextOf(u));
  }
  for (const n of outputById.values()) out.outputTokens += n;
  try {
    const raw = await readFile(file.path.replace(/\.jsonl$/, ".meta.json"), "utf8");
    const meta = JSON.parse(raw) as { agentType?: string };
    if (meta.agentType) out.type = meta.agentType;
  } catch {
    /* older transcripts have no meta file */
  }
  return out;
}

/** The digest of one main transcript and its subagent transcripts. Flags are added by the caller. */
export async function digestFile(file: TranscriptFile, subagents: TranscriptFile[] = []): Promise<SessionDigest> {
  const b = new Builder(file);
  for await (const rec of parseTranscript(file.path)) b.add(rec);
  const d = b.finish();
  // An event that woke nothing up is noise. A slash command that reached the model loaded a skill.
  // A command with no model call is one Claude Code handled itself.
  d.prompts = d.prompts.filter((p) => p.kind !== "event" || p.modelCalls);
  for (const p of d.prompts) {
    if (p.kind !== "command") continue;
    if (!p.modelCalls) p.local = true;
    else if (!p.local) d.skills[p.command!] = (d.skills[p.command!] ?? 0) + 1;
  }
  d.project = sessionProject(d.cwd, file.projectSlug);
  for (const s of subagents) d.subagents.push(await subagentDigest(s));
  return d;
}

interface Corpus {
  mains: TranscriptFile[];
  subagents: Map<string, TranscriptFile[]>;
}

async function corpus(files?: TranscriptFile[]): Promise<Corpus> {
  const subagents = new Map<string, TranscriptFile[]>();
  const mains: TranscriptFile[] = [];
  for (const f of files ?? (await discoverTranscripts())) {
    if (f.isSubagent) pushTo(subagents, f.sessionId, f);
    else mains.push(f);
  }
  return { mains, subagents };
}

async function flagsBySession(home: string): Promise<Map<string, SessionDigest["flags"]>> {
  const out = new Map<string, SessionDigest["flags"]>();
  for (const f of await auditFlags(home)) pushTo(out, f.sessionId, { tripwire: f.tripwire, summary: f.summary });
  return out;
}

/** One session by its id or the start of its id. Throws a readable error for no match or several. */
export async function digestSession(home: string, id: string, files?: TranscriptFile[]): Promise<SessionDigest> {
  const c = await corpus(files);
  const hits = c.mains.filter((f) => f.sessionId.startsWith(id));
  if (!hits.length) throw new Error(`No session starts with "${id}".`);
  if (hits.length > 1) {
    const ids = hits.slice(0, 5).map((f) => f.sessionId).join(", ");
    throw new Error(`${hits.length} sessions start with "${id}": ${ids}. Give more of the id.`);
  }
  const d = await digestFile(hits[0], c.subagents.get(hits[0].sessionId));
  d.flags = (await flagsBySession(home)).get(d.sessionId) ?? [];
  return d;
}

export interface WeekDigest {
  since: string;
  /** Sessions the user typed in, oldest first. */
  sessions: SessionDigest[];
  /** Sessions in the window that are left out, by reason. Never dropped without a count. */
  leftOut: { notInteractive: number; nothingTyped: number };
  /** Sessions that ended in the 7 days before `since`, for the change from the week before. Only when asked for. */
  previous?: SessionDigest[];
}

/** Every session active at or after `since` that the user typed in, outside Watchful's own folders. */
export async function digestWeek(
  home: string,
  since: string,
  files?: TranscriptFile[],
  opts: { previous?: boolean } = {},
): Promise<WeekDigest> {
  const t0 = Date.parse(since);
  const before = t0 - 7 * DAY_MS;
  const c = await corpus(files);
  const flags = await flagsBySession(home);
  const out: WeekDigest = { since, sessions: [], leftOut: { notInteractive: 0, nothingTyped: 0 } };
  if (opts.previous) out.previous = [];
  for (const f of c.mains) {
    if (f.mtimeMs < (opts.previous ? before : t0)) continue;
    const d = await digestFile(f, c.subagents.get(f.sessionId));
    if (!d.end || d.cwd?.startsWith(home)) continue;
    if (Date.parse(d.end) < t0) {
      const typed = d.interactive && d.prompts.some((p) => p.kind !== "event" && p.modelCalls);
      if (out.previous && typed && Date.parse(d.end) >= before) out.previous.push(d);
      continue;
    }
    if (!d.interactive) out.leftOut.notInteractive++;
    else if (!d.prompts.some((p) => p.kind !== "event" && p.modelCalls)) out.leftOut.nothingTyped++;
    else out.sessions.push({ ...d, flags: flags.get(d.sessionId) ?? [] });
  }
  out.sessions.sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""));
  return out;
}
