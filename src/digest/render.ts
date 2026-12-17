/**
 * The digest as plain text for a reviewer agent, held under a token cap. Detail steps down until the text fits:
 * shorter prompt quotes first, then fewer prompts per session, then fewer sessions. Every cut is counted in the
 * text, so the reader knows what it is not seeing. `renderFullSession` is the fuller view of one session: each
 * prompt at length, the outcome facts of the step, and how Claude closed it.
 */
import { clip, median, plural } from "../util/text.js";
import { HEAVY_CONTEXT, type LastCheck, type PromptDigest, type SessionDigest, type WeekDigest } from "./index.js";

/** The cap the reviewer's input must stay under. */
const MAX_TOKENS = 8_000;
/** The cap on one session shown in full. */
const FULL_TOKENS = 6_000;
/**
 * Claude's closing messages: 600 characters each, and about 3,000 tokens for a whole session. Measured
 * 2026-11-15 on 40 sessions: 136 tokens a step at 600 characters, and only the 4 sessions past 20 steps need
 * the shared budget.
 */
const CLOSING_CHARS = 600;
const CLOSING_BUDGET = 12_000;
/** Digest text is dense with numbers and ids, which take more tokens per character than prose (about 4). */
const CHARS_PER_TOKEN = 3.5;
export const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

/** Claude Code's prompt cache lives an hour: a longer break means the next prompt rebuilds it. */
const AWAY_SECONDS = 3_600;
const MAX_FLAGS = 5;

interface Detail {
  /** Longest prompt quote, in characters. */
  quote: number;
  /** Most steps shown per session. */
  prompts: number;
  /** Quote Watchful's last few flags under their counts. */
  flagText: boolean;
  /** Longest quote of Claude's closing message for a step. 0 leaves it out, with the outcome facts. */
  closing: number;
}

const LEVELS: Detail[] = [
  { quote: 300, prompts: Infinity, flagText: true, closing: 0 },
  { quote: 160, prompts: Infinity, flagText: true, closing: 0 },
  { quote: 160, prompts: Infinity, flagText: false, closing: 0 },
  { quote: 100, prompts: 12, flagText: false, closing: 0 },
  { quote: 80, prompts: 8, flagText: false, closing: 0 },
  { quote: 80, prompts: 6, flagText: false, closing: 0 },
  { quote: 60, prompts: 4, flagText: false, closing: 0 },
  { quote: 60, prompts: 3, flagText: false, closing: 0 },
  { quote: 60, prompts: 2, flagText: false, closing: 0 },
  { quote: 60, prompts: 1, flagText: false, closing: 0 },
  { quote: 0, prompts: 0, flagText: false, closing: 0 },
];

/**
 * Levels for the full view of a session with this many steps: prompts shorten first, then closings, then steps.
 * With fewer steps shown, each closing gets a larger share of the budget again.
 */
function fullLevels(steps: number): Detail[] {
  const share = (shown: number) => Math.min(CLOSING_CHARS, Math.floor(CLOSING_BUDGET / Math.max(1, shown)));
  const all = { prompts: Infinity, closing: share(steps) };
  const fewer = [40, 30, 20, 12, 6, 3, 1].filter((n) => n < steps);
  return [
    { ...all, quote: 1_500, flagText: true },
    { ...all, quote: 600, flagText: true },
    { ...all, quote: 300, flagText: true },
    { ...all, quote: 160, flagText: false },
    { ...all, quote: 160, flagText: false, closing: Math.max(80, Math.floor(all.closing / 2)) },
    ...fewer.map((n) => ({ quote: 160, prompts: n, flagText: false, closing: share(n) })),
  ];
}

const num = (n: number): string => n.toLocaleString("en-US");
/** Token counts: 931, 62k, 3.7M. */
function k(n: number): string {
  if (n < 1000) return String(n);
  return n < 999_500 ? `${Math.round(n / 1000)}k` : `${(n / 1e6).toFixed(1)}M`;
}
/** "1 prompt", "4,417 prompts". */
const count = (n: number, one: string): string => `${num(n)} ${n === 1 ? one : `${one}s`}`;
/** What the user did: typed prompts and slash commands that reached the model. */
const asked = (p: PromptDigest): boolean => p.kind === "typed" || (p.kind === "command" && !p.local);
const sum = <T>(xs: T[], f: (x: T) => number): number => xs.reduce((a, x) => a + f(x), 0);

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.round(seconds / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** "Bash 30, Read 12", most used first. */
function counts(by: Record<string, number>, max = 6): string {
  const sorted = Object.entries(by).sort((a, b) => b[1] - a[1]);
  const shown = sorted.slice(0, max).map(([name, n]) => `${name} ${n}`);
  if (sorted.length > max) shown.push(`${sorted.length - max} more`);
  return shown.join(", ");
}

const stamp = (iso?: string): string => (iso ? `${iso.slice(5, 10)} ${iso.slice(11, 16)}` : "unknown time");

function workLine(p: PromptDigest): string {
  if (!p.modelCalls) return "no reply from Claude";
  const parts: string[] = [];
  if (p.idleSeconds >= AWAY_SECONDS) parts.push(`after ${duration(p.idleSeconds)} away`);
  parts.push(p.calls ? `${count(p.calls, "tool call")} (${counts(p.tools)})` : "no tool calls");
  if (p.failed) parts.push(`${p.failed} failed (${counts(p.failedTools)})`);
  parts.push(`${k(p.outputTokens)} output tokens`);
  const grew = p.contextStart === p.contextEnd ? "" : `${k(p.contextStart)} to `;
  parts.push(`context ${grew}${k(p.contextEnd)}`);
  parts.push(duration(p.seconds));
  if (p.compactedAt) parts.push(`compacted at ${k(p.compactedAt)}`);
  if (p.interrupted) parts.push("interrupted by the user");
  return parts.join(", ");
}

/**
 * A step whose last check failed, in the check's own words. A check that failed and then passed is ordinary
 * work and is left out (the first user's marks, 2026-11-15).
 */
function checkPart(p: PromptDigest): string {
  return `the step ended with a test, typecheck or build failing ("${clip(p.checkFailure ?? "", 120)}")`;
}

/** The outcome facts of a step, as one line; empty when there are none. */
function factLine(p: PromptDigest): string {
  const parts: string[] = [];
  if (p.endedFailing) parts.push(checkPart(p));
  if (p.commits) parts.push(count(p.commits, "commit"));
  if (p.pushes) parts.push(plural(p.pushes, "push", "pushes"));
  if (p.plans) parts.push(`${count(p.plans, "plan")} put to the user`);
  if (p.questions) parts.push(`asked the user ${plural(p.questions, "time")}`);
  return parts.join("; ");
}

/** `day` is the session's first day: a prompt on a later day shows its date too. */
function promptLines(p: PromptDigest, n: number, detail: Detail, day?: string): string[] {
  const when = p.at?.slice(0, 10) === day ? stamp(p.at).slice(6) : stamp(p.at);
  const cut = p.chars > detail.quote ? ` (${num(p.chars)} chars)` : "";
  const first = p.kind === "event" ? `${n}. ${when} ${p.text}` : `${n}. ${when} "${clip(p.text, detail.quote)}"${cut}`;
  const lines = [first, `   ${workLine(p)}`];
  if (!detail.closing) return lines;
  const facts = factLine(p);
  if (facts) lines.push(`   Facts: ${facts}`);
  if (p.closing) lines.push(`   Claude closed with: "${clip(p.closing.replace(/\s+/g, " "), detail.closing)}"`);
  return lines;
}

/** How the session's last check ended, in words; empty when none ran, which says nothing either way. */
function checkedLine(last: LastCheck): string[] {
  return last === "none" ? [] : [`Checked: the session's last test, typecheck or build ${last}`];
}

/** The user's time in the session: how long steps took, and how long they were away. */
function timeLine(steps: PromptDigest[]): string {
  const took = steps.filter((p) => p.modelCalls).map((p) => p.seconds);
  const away = steps.filter((p) => p.idleSeconds >= AWAY_SECONDS);
  const parts = [`Your time: ${count(steps.filter(asked).length, "prompt")}`];
  if (took.length) {
    parts.push(
      `a step took ${duration(Math.round(median(took)))} at the median, ${duration(Math.max(...took))} at most`,
    );
  }
  if (away.length) {
    parts.push(`${plural(away.length, "break")} over 1h (${duration(sum(away, (p) => p.idleSeconds))} away)`);
  }
  return parts.join("; ");
}

/** Session lines only the full view carries: the last check, what shipped, plans and questions, the user's time. */
function outcomeLines(d: SessionDigest): string[] {
  const lines = checkedLine(d.lastCheck);
  const total = (f: (p: PromptDigest) => number) => sum(d.prompts, f);
  const shipped = [
    ...(total((p) => p.commits) ? [count(total((p) => p.commits), "commit")] : []),
    ...(total((p) => p.pushes) ? [plural(total((p) => p.pushes), "push", "pushes")] : []),
  ];
  if (shipped.length) lines.push(`Shipped: ${shipped.join(", ")}`);
  const plans = total((p) => p.plans);
  const questions = total((p) => p.questions);
  if (plans || questions) {
    lines.push(`Decisions: ${count(plans, "plan")} put to you; Claude asked you ${plural(questions, "time")}`);
  }
  lines.push(timeLine(d.prompts.filter((p) => !p.local)));
  return lines;
}

/** The prompts to show when a session has more than fit: how it opened, then the ones with the most work. */
function pick(prompts: PromptDigest[], max: number): Set<PromptDigest> {
  if (prompts.length <= max) return new Set(prompts);
  const heavy = prompts.slice(1).sort((a, b) => b.calls - a.calls || b.outputTokens - a.outputTokens);
  return new Set([prompts[0], ...heavy].slice(0, max));
}

function subagentLine(d: SessionDigest): string {
  const types: Record<string, number> = {};
  for (const s of d.subagents) types[s.type] = (types[s.type] ?? 0) + 1;
  const calls = sum(d.subagents, (s) => s.calls);
  const output = sum(d.subagents, (s) => s.outputTokens);
  const peak = Math.max(...d.subagents.map((s) => s.peakContext));
  const cost = `${count(calls, "tool call")}, ${k(output)} output tokens, largest context ${k(peak)}`;
  return `Subagents: ${counts(types)} (${cost})`;
}

function flagLines(d: SessionDigest, text: boolean): string[] {
  const by: Record<string, number> = {};
  for (const f of d.flags) by[f.tripwire] = (by[f.tripwire] ?? 0) + 1;
  const lines = [`Watchful flags: ${counts(by, 8)}`];
  if (text) for (const f of d.flags.slice(-MAX_FLAGS)) lines.push(`- ${f.tripwire}: ${clip(f.summary, 140)}`);
  return lines;
}

function headerLines(d: SessionDigest, detail: Detail): string[] {
  const calls = sum(d.prompts, (p) => p.calls);
  const failed = sum(d.prompts, (p) => p.failed);
  const span = d.start && d.end ? `, ${duration(Math.round((Date.parse(d.end) - Date.parse(d.start)) / 1000))}` : "";
  const lines = [
    `## ${d.project} ${d.sessionId.slice(0, 8)}, ${stamp(d.start)} to ${stamp(d.end)}${span}`,
    [
      count(d.prompts.filter(asked).length, "prompt"),
      `${count(calls, "tool call")}${failed ? `, ${failed} failed` : ""}`,
      `${k(sum(d.prompts, (p) => p.outputTokens))} output tokens`,
      `peak context ${k(d.peakContext)}`,
      ...(d.compactions ? [`compacted ${plural(d.compactions, "time")}`] : []),
    ].join("; "),
  ];
  const tools: Record<string, number> = {};
  for (const p of d.prompts) for (const [name, n] of Object.entries(p.tools)) tools[name] = (tools[name] ?? 0) + n;
  if (calls) lines.push(`Tools: ${counts(tools, 8)}`);
  if (Object.keys(d.skills).length) lines.push(`Skills: ${counts(d.skills, 8)}`);
  if (d.subagents.length) lines.push(subagentLine(d));
  const local = d.prompts.filter((p) => p.local).map((p) => `/${p.command}`);
  if (local.length) lines.push(`Commands Claude Code handled itself: ${local.join(", ")}`);
  if (d.flags.length) lines.push(...flagLines(d, detail.flagText));
  if (detail.closing) lines.push(...outcomeLines(d));
  return lines;
}

function sessionLines(d: SessionDigest, detail: Detail): string[] {
  // A command Claude Code handled itself is listed in the header, not as a step.
  const steps = d.prompts.filter((p) => !p.local);
  const lines = headerLines(d, detail);
  const shown = pick(steps, detail.prompts);
  const day = d.start?.slice(0, 10);
  steps.forEach((p, i) => {
    if (shown.has(p)) lines.push(...promptLines(p, i + 1, detail, day));
  });
  const hidden = steps.filter((p) => !shown.has(p));
  if (hidden.length && detail.prompts > 0) {
    const work = `${count(sum(hidden, (p) => p.calls), "tool call")}, ${sum(hidden, (p) => p.failed)} failed`;
    lines.push(`(${count(hidden.length, "more step")} not shown: ${work})`);
  }
  return lines;
}

/** How many of the week's sessions ran a check, and how many ended with one failing. */
function checksLine(s: SessionDigest[]): string {
  const ran = s.filter((d) => d.lastCheck !== "none").length;
  const failing = s.filter((d) => d.lastCheck === "failed").length;
  return `Checks: a test, typecheck or build ran in ${ran} of ${s.length} sessions; ${failing} ended with one failing`;
}

function weekHeader(w: WeekDigest): string[] {
  const s = w.sessions;
  const projects: Record<string, number> = {};
  const skills: Record<string, number> = {};
  for (const d of s) {
    projects[d.project] = (projects[d.project] ?? 0) + 1;
    for (const [name, n] of Object.entries(d.skills)) skills[name] = (skills[name] ?? 0) + n;
  }
  const prompts = s.flatMap((d) => d.prompts);
  const calls = sum(prompts, (p) => p.calls);
  const failed = sum(prompts, (p) => p.failed);
  const rate = calls ? ` (${Math.round((100 * failed) / calls)}%)` : "";
  const typed = prompts.filter(asked).length;
  const lines = [
    `Watchful digest: sessions since ${w.since.slice(0, 10)} (times UTC)`,
    `${plural(s.length, "session")} in ${plural(Object.keys(projects).length, "project")}: ${counts(projects, 10)}`,
    `Totals: ${count(typed, "prompt")}, ${count(calls, "tool call")}, ${failed} failed${rate}, ` +
      `${k(sum(prompts, (p) => p.outputTokens))} output tokens`,
    `Context: ${s.filter((d) => d.peakContext >= HEAVY_CONTEXT).length} of ${s.length} sessions passed ` +
      `${k(HEAVY_CONTEXT)}; ${s.filter((d) => d.compactions).length} compacted`,
  ];
  if (Object.keys(skills).length) lines.push(`Skills: ${counts(skills, 10)}`);
  lines.push(checksLine(s));
  const { notInteractive, nothingTyped } = w.leftOut;
  if (notInteractive || nothingTyped) {
    lines.push(`Left out: ${notInteractive} run by another program, ${nothingTyped} with nothing typed`);
  }
  return lines;
}

const join = (blocks: string[][]): string => blocks.map((b) => b.join("\n")).join("\n\n");

/** One session, at the most detail that fits the cap. */
export function renderSession(d: SessionDigest, maxTokens = MAX_TOKENS): string {
  const head = ["Watchful digest: one session (times UTC)"];
  let text = "";
  for (const level of LEVELS) {
    text = join([head, sessionLines(d, level)]);
    if (estimateTokens(text) <= maxTokens) break;
  }
  return text;
}

/** One session in full: every step with its outcome facts and Claude's closing message, under the cap. */
export function renderFullSession(d: SessionDigest, maxTokens = FULL_TOKENS): string {
  const head = ["Watchful digest: one session in full (times UTC)"];
  let text = "";
  for (const level of fullLevels(d.prompts.filter((p) => !p.local).length)) {
    text = join([head, sessionLines(d, level)]);
    if (estimateTokens(text) <= maxTokens) break;
  }
  return text;
}

/**
 * The week, at the most detail that fits the cap. When even one line per session is too long, the oldest
 * sessions are left out and counted.
 */
export function renderWeek(w: WeekDigest, maxTokens = MAX_TOKENS): string {
  if (!w.sessions.length) return [...weekHeader(w), "", "No session you typed in during this time."].join("\n");
  const head = weekHeader(w);
  for (const level of LEVELS) {
    const text = join([head, ...w.sessions.map((d) => sessionLines(d, level))]);
    if (estimateTokens(text) <= maxTokens) return text;
  }
  const last = LEVELS[LEVELS.length - 1];
  for (let skip = 1; skip < w.sessions.length; skip++) {
    const note = [`(${plural(skip, "older session")} not shown; the totals above count them)`];
    const text = join([head, note, ...w.sessions.slice(skip).map((d) => sessionLines(d, last))]);
    if (estimateTokens(text) <= maxTokens) return text;
  }
  return join([head, [`(${plural(w.sessions.length, "session")} not shown; the totals above count them)`]]);
}
