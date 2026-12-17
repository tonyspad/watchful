/**
 * In-session handoff recommendation. On each new user request (UserPromptSubmit), when this session carries far
 * more than a fresh one would, Watchful adds a short note to Claude's context. Claude judges whether the request
 * starts a new task. If it does, Claude recommends a handoff note and /clear in its own reply; if the task is
 * under way, Claude ends its reply with a /compact line to type (ADR-0052 item 3).
 *
 * No fixed token threshold: the bar is the user's own fresh-session context (median context at the 10th call
 * of recent sessions). A handoff costs about one call at the current size; each later call saves the current
 * size minus the baseline. At 2x the baseline that breaks even in 2 calls, and the first user's requests average
 * about 9 calls (30 days of transcripts, 2026-09-28). The real cost of a handoff is lost context, so the
 * trigger is the task boundary, and Claude judges it.
 *
 * The ratio is 2.5 (ADR-0041 item 5): at 2, a handoff file followed 13 of 141 notes within 15 minutes
 * (counted 2026-11-14), under the 20% bar, and half the notes fired below 2.5x.
 */
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { SessionState } from "./state.js";
import { appendPrivate, readJsonl, readJsonOr, writeAtomic } from "../util/fs.js";
import { kTokens, NEXT, note } from "../util/note.js";
import { localDay } from "../util/time.js";

export const HANDOFF = {
  /** Recommend once the session carries this many times the baseline. */
  ratio: 2.5,
  /** Fresh-session context before enough sessions have been seen. The first user's median, 2026-09-28. */
  defaultBaseline: 78_000,
  /** Samples kept for the rolling median. */
  samples: 30,
  /** After a recommendation, wait until the context grows by this factor before the next. */
  backoff: 1.5,
  /** A handoff or a typed /compact this soon after a note follows it (ADR-0041 item 5, ADR-0052 item 2). */
  followMs: 15 * 60_000,
};

interface Baseline { samples: number[] }

const baselinePath = (home: string) => join(home, "state", "baseline.json");

export async function loadBaseline(home: string): Promise<Baseline> {
  return readJsonOr<Baseline>(baselinePath(home), { samples: [] });
}

export async function addBaselineSample(home: string, ctx: number): Promise<void> {
  const b = await loadBaseline(home);
  b.samples = [...b.samples, ctx].slice(-HANDOFF.samples);
  await writeAtomic(baselinePath(home), JSON.stringify(b));
}

/** Median of the samples; the default until 5 sessions have been seen. */
export function baselineTokens(b: Baseline): number {
  if (b.samples.length < 5) return HANDOFF.defaultBaseline;
  const s = [...b.samples].sort((x, y) => x - y);
  return s[s.length >> 1];
}

/** Whether to recommend a handoff on this request. Pure. */
export function shouldRecommend(s: SessionState, baseline: number): boolean {
  const ctx = s.lastContext ?? 0;
  if (ctx < HANDOFF.ratio * baseline) return false;
  if (s.handoffNudge && ctx < s.handoffNudge.context * HANDOFF.backoff) return false;
  return true;
}

/** Where the note goes: the project's .scratch folder when it has one, else ~/.watchful/handoffs. */
export function handoffPath(home: string, cwd: string | undefined, now = new Date()): string {
  const date = `${localDay(now)}-${now.toTimeString().slice(0, 5).replace(":", "")}`;
  if (cwd && existsSync(join(cwd, ".scratch"))) return join(cwd, ".scratch", `handoff-${date}.md`);
  return join(home, "handoffs", `${cwd ? basename(cwd) : "session"}-${date}.md`);
}

/** Whether the user has their own handoff skill, which then owns the note's format. */
export const hasHandoffSkill = (
  skills = process.env.WATCHFUL_CLAUDE_SKILLS?.split(":")[0] ?? join(homedir(), ".claude", "skills"),
): boolean =>
  existsSync(join(skills, "handoff", "SKILL.md"));

/** A file named like a handoff note. */
export const isHandoffFile = (path: string): boolean => /handoff[^/]*\.md$/i.test(path);

/** A shell redirect or `tee` into a file named like a handoff note. Reading one with `cat` is not a write. */
const SHELL_WRITE = /(?:>>?|\btee\s+(?:-a\s+)?)\s*["']?([^\s"'|;&]*handoff[^/\s"'|;&]*\.md)/i;

/** The file a tool call wrote, as the call named it, when it is named like a handoff note. */
export function handoffFile(tool: string, input: Record<string, unknown>): string | undefined {
  if (tool === "Write" || tool === "Edit") {
    return typeof input.file_path === "string" && isHandoffFile(input.file_path) ? input.file_path : undefined;
  }
  if (tool === "Bash" && typeof input.command === "string") return SHELL_WRITE.exec(input.command)?.[1];
  return undefined;
}

/**
 * Whether a tool call writes a handoff (ADR-0052 item 1): the handoff skill was loaded, whatever file it then
 * writes to, or a file named like a handoff note was written with Write, Edit or the shell.
 */
export function writesHandoff(tool: string, input: Record<string, unknown>): boolean {
  if (tool === "Skill") return typeof input.skill === "string" && /(^|:)handoff$/.test(input.skill);
  return handoffFile(tool, input) !== undefined;
}

/**
 * The handoff notes Watchful saw Claude write on this machine: one `{ path, at }` per line. A session start
 * points Claude at a note in a project's .scratch folder, or moves one out of it, only when the note is on this
 * list. A file that came with a clone or a download is not on it, so it is never handed to Claude to continue.
 */
const writtenFile = (home: string): string => join(home, "handoffs", "written.jsonl");

interface WrittenNote {
  path: string;
  at: string;
}

/** A path with its links resolved, so /tmp and /private/tmp name the same note. The file may not exist yet. */
export async function notePath(path: string): Promise<string> {
  const full = resolve(path);
  try {
    return await realpath(full);
  } catch {
    return join(await realpath(dirname(full)).catch(() => dirname(full)), basename(full));
  }
}

/** The full path of a note a tool call named: `~/` and paths from the session's folder are resolved. */
export function noteTarget(file: string, cwd: string | undefined, userHome = homedir()): string | undefined {
  if (file.startsWith("~/")) return join(userHome, file.slice(2));
  if (isAbsolute(file)) return file;
  // A shell variable cannot be resolved here; such a note is simply not on the list.
  return cwd && !file.includes("$") ? resolve(cwd, file) : undefined;
}

/** The paths on the list. */
export async function knownHandoffNotes(home: string): Promise<Set<string>> {
  const entries = await readJsonl<Partial<WrittenNote>>(writtenFile(home));
  return new Set(entries.map((e) => e.path).filter((p): p is string => typeof p === "string"));
}

/** Put a note on the list, once. */
export async function recordHandoffNote(home: string, path: string, now = new Date()): Promise<void> {
  const full = await notePath(path);
  if ((await knownHandoffNotes(home)).has(full)) return;
  await appendPrivate(writtenFile(home), `${JSON.stringify({ path: full, at: now.toISOString() })}\n`);
}

/** Drop the notes that no longer exist (moved by the sweep, or deleted), so the list stays short. */
export async function forgetMissingNotes(home: string): Promise<void> {
  const entries = await readJsonl<Partial<WrittenNote>>(writtenFile(home));
  const kept = entries.filter((e) => typeof e.path === "string" && existsSync(e.path));
  if (kept.length === entries.length) return;
  await writeAtomic(writtenFile(home), kept.map((e) => `${JSON.stringify(e)}\n`).join(""));
}

/** The note the user is shown directly when the recommendation fires (ADR-0058 item 1, ADR-0060 item 1). */
export function handoffMessage(s: SessionState, baseline: number): string {
  const now = kTokens(s.lastContext ?? 0);
  return note(
    "this session is large.",
    ["Cost", `about ${now} tokens re-sent on every call; a fresh session starts near ${kTokens(baseline)}.`],
    [NEXT, "Claude suggests a handoff note or a /compact line in its reply."],
  );
}

/** What Claude is asked to keep at a compaction, in the order the user reads it (ADR-0060 item 2). */
export const KEEP_SLOTS =
  "Goal, Decided, Done, Results, Files, Open (still needed here), Later (ideas for another day)";

/** The line the user types after the keep list. It adds to the usual summary and replaces none of it. */
export const COMPACT_LINE = "/compact as usual, and make sure the Watchful keep list above survives";

/**
 * The note added to Claude's context. Short: it is paid for on every later call. Two branches (ADR-0052 item 3):
 * a new task gets the handoff recommendation at the top of the reply, a task under way gets a keep list and a
 * `/compact` line at the end of it (ADR-0060 item 2).
 */
export function recommendation(s: SessionState, baseline: number, path: string, skill = false): string {
  const k = kTokens;
  const ctx = s.lastContext ?? 0;
  const perRequest = Math.max(1, Math.round((s.apiCalls ?? s.turns) / Math.max(1, s.userMessages ?? 1)));
  const saving = (ctx - baseline) * perRequest;
  return [
    `Watchful: this session re-sends about ${k(ctx)} tokens on every call; a fresh session starts near ${k(baseline)}.`,
    `At about ${perRequest} calls per request, that is roughly ${k(saving)} tokens each.`,
    `If the user's message starts a new task, open your reply with a short recommendation:`,
    skill
      ? `use the handoff skill to write a note, then /clear and say go; Watchful points the new session at it.`
      : `write a handoff note (goal, decisions, open tasks, key files, ideas for later) to ${path}, ` +
        `then /clear and say go; Watchful points the new session at it.`,
    `Write it only if they agree.`,
    `If it continues the current task, do the work, then end with a line "Watchful: keep list" and`,
    `one short bullet per slot that applies, in this order: ${KEEP_SLOTS}.`,
    `Then "Next: type" and, on its own line: ${COMPACT_LINE}`,
  ].join(" ");
}
