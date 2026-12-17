/**
 * The follow-up on what earlier reviews gave (ADR-0041 item 4): last week's habit and every rule in force, each
 * with its number in the 7 days before it and in the sessions started since. Pure, no model. The lines are
 * counts for the user to judge; nothing here says a habit or a rule caused a change.
 */
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { HEAVY_CONTEXT, type SessionDigest } from "../digest/index.js";
import { median, plural } from "../util/text.js";
import { DAY_MS } from "../util/time.js";
import { MEASURES, type Measure } from "./report.js";
import type { SavedReview, Verdict } from "./store.js";

/** A habit or a rule a review gave, with the day it started and the number named for it. */
interface Tracked {
  review: SavedReview;
  on: "habit" | "rule";
  text: string;
  /** When it started to count: the review for a habit, the user's yes for a rule. */
  at: string;
  measure?: Measure;
  /** A rule in one project's file: that project's folder. Sessions elsewhere are not counted for it. */
  project?: string;
  verdict?: Verdict;
}

/** Sessions since a change below this are shown as counts with "too few to tell". */
const ENOUGH_SESSIONS = 10;
const BEFORE_DAYS = 7;
/** How far back a week review reads, at most, to count what earlier reviews and kept skills need. */
export const LOOK_BACK_DAYS = 28;
const WORDS_MATCHED = 3;

export const verdictOn = (r: SavedReview, on: Verdict["on"]): Verdict | undefined =>
  r.verdicts?.find((v) => v.on === on);

/** How many things the user typed in a session: prompts and their own slash commands. */
export const typedCount = (d: SessionDigest): number =>
  d.prompts.filter((p) => p.kind === "typed" || (p.kind === "command" && !p.local)).length;

/**
 * The habit a week review follows up: the one the newest week review gave. "None" is no habit. With `before`, the
 * newest week review saved before that one: the habit a saved week review asked about, which its own habit has
 * since replaced as the newest.
 */
export function weekHabit(all: SavedReview[], before?: SavedReview): Tracked | undefined {
  const r = all.filter((x) => x.scope === "week" && x.report && (!before || x.at < before.at)).pop();
  const text = r?.report?.habit;
  if (!r || !text || /^none\b/i.test(text)) return undefined;
  return { review: r, on: "habit", text, at: r.at, measure: r.report?.habitNumber, verdict: verdictOn(r, "habit") };
}

/**
 * The folder a project rule belongs to; undefined for a rule in the user's own instructions, which reach every project.
 */
function ruleProject(r: SavedReview, userHome: string): string | undefined {
  const file = r.decision?.applied?.file ?? r.report?.rule?.file ?? "";
  if (file.startsWith("~/") || file.startsWith(join(userHome, ".claude"))) return undefined;
  return isAbsolute(file) ? dirname(file) : r.cwd;
}

/** Every rule the user said yes to that is still in its file and not dropped, oldest first. */
export function rulesInForce(all: SavedReview[], userHome = homedir()): Tracked[] {
  const out: Tracked[] = [];
  for (const r of all) {
    const rule = r.report?.rule;
    const verdict = verdictOn(r, "rule");
    if (!rule || r.decision?.status !== "applied" || r.decision.applied?.undoneAt || verdict?.answer === "drop")
      continue;
    out.push({
      review: r,
      on: "rule",
      text: rule.text,
      at: r.decision.at,
      measure: r.report?.ruleNumber,
      project: ruleProject(r, userHome),
      verdict,
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * What the user has not answered on yet: last week's habit (the one `before` asked about, when given), then each rule
 * in force.
 */
export function waiting(all: SavedReview[], userHome = homedir(), before?: SavedReview): Tracked[] {
  return [weekHabit(all, before), ...rulesInForce(all, userHome)].filter((t): t is Tracked => Boolean(t && !t.verdict));
}

/** The earliest moment a follow-up needs sessions from, so the caller knows how far back to read. */
export function earliestNeeded(all: SavedReview[], userHome = homedir()): number | undefined {
  const starts = waiting(all, userHome).filter((t) => t.measure).map((t) => Date.parse(t.at) - BEFORE_DAYS * DAY_MS);
  return starts.length ? Math.min(...starts) : undefined;
}

function hit(m: Exclude<Measure, "prompts">, d: SessionDigest): boolean {
  switch (m) {
    case "past200k":
      return d.peakContext > HEAVY_CONTEXT;
    case "compacted":
      return d.compactions > 0;
    case "failing":
      return d.lastCheck === "failed";
    case "planBack":
      return d.prompts.some((p) => (p.failedTools.ExitPlanMode ?? 0) > 0);
  }
}

/** One measure over some sessions, in words: "26 of 40 sessions past 200k", or the short "2 of 5". */
function reading(m: Measure, sessions: SessionDigest[], short = false): string {
  const n = sessions.length;
  if (!n) return "no sessions";
  if (m === "prompts") {
    const mid = median(sessions.map(typedCount));
    return short ? `a median of ${mid} over ${n}` : `a median of ${mid} ${MEASURES.prompts}, over ${n} sessions`;
  }
  const hits = sessions.filter((d) => hit(m, d)).length;
  return short ? `${hits} of ${n}` : `${hits} of ${n} ${MEASURES[m]}`;
}

export const inProject = (d: SessionDigest, project?: string): boolean =>
  !project || d.cwd === project || Boolean(d.cwd?.startsWith(`${project}/`));

/** The projects of some sessions, most sessions first: "my-app 3, docs 2". */
function mix(sessions: SessionDigest[]): string {
  const n = new Map<string, number>();
  for (const d of sessions) n.set(d.project, (n.get(d.project) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]).map(([p, k]) => `${p} ${k}`).join(", ");
}

/** The number line for one habit or rule: before, since, where, and whether that is enough to tell. */
function numberLine(t: Tracked, sessions: SessionDigest[]): string {
  if (!t.measure) return "Nothing to count for this one.";
  const at = Date.parse(t.at);
  const started = (d: SessionDigest) => Date.parse(d.start ?? d.end ?? "");
  const mine = sessions.filter((d) => inProject(d, t.project));
  const before = mine.filter((d) => started(d) < at && started(d) >= at - BEFORE_DAYS * DAY_MS);
  const since = mine.filter((d) => started(d) >= at);
  const where = since.length ? ` (${mix(since)})` : "";
  const enough = since.length < ENOUGH_SESSIONS ? " Too few sessions since to tell yet." : "";
  return (
    `${reading(t.measure, before)} in the ${BEFORE_DAYS} days before, ` +
    `${reading(t.measure, since, true)} since${where}.${enough}`
  );
}

/** The first words of the habit's quoted phrase that are long enough to search for; empty when it quotes nothing. */
function habitWords(habit: string): string[] {
  const quoted = /["“]([^"”]+)["”]/.exec(habit)?.[1] ?? "";
  return quoted.toLowerCase().split(/[^a-z0-9']+/).filter((w) => w.length >= 4).slice(0, WORDS_MATCHED);
}

/**
 * In how many sessions since the habit the user typed its words. A floor: they may have tried it in other
 * words, so the user is asked as well. Undefined when the habit quotes no words to look for.
 */
export function saidIn(
  t: Tracked,
  sessions: SessionDigest[],
): { hits: number; of: number; carried: number } | undefined {
  const words = habitWords(t.text);
  if (!words.length) return undefined;
  const at = Date.parse(t.at);
  const since = sessions.filter((d) => Date.parse(d.end ?? d.start ?? "") >= at);
  const said = (d: SessionDigest) =>
    d.prompts.some(
      (p) =>
        p.kind === "typed" &&
        Date.parse(p.at ?? d.end ?? "") >= at &&
        words.every((w) => p.text.toLowerCase().includes(w)),
    );
  // The number line counts sessions started since; this counts every session typed in since. `carried` is the gap.
  const carried = since.filter((d) => Date.parse(d.start ?? d.end ?? "") < at).length;
  return { hits: since.filter(said).length, of: since.length, carried };
}

export const shortDay = (iso: string): string =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });

function habitLines(t: Tracked, sessions: SessionDigest[]): string[] {
  const said = saidIn(t, sessions);
  const out = [`Last week's habit (${shortDay(t.at)}): ${t.text}`, `  Its number: ${numberLine(t, sessions)}`];
  if (said) {
    const carried = said.carried
      ? ` (${said.carried} of them started before it, so the number above leaves them out)`
      : "";
    out.push(
      `  Your words turned up in at least ${said.hits} of ${plural(said.of, "session")} you typed in since${carried}.`,
    );
  }
  out.push(t.verdict ? `  You said: ${t.verdict.answer}.` : "  Did you try it? Keep it, change it, or drop it?");
  return out;
}

function ruleLines(t: Tracked, sessions: SessionDigest[]): string[] {
  const where = t.project ? `, in ${t.project.split("/").pop()} only` : "";
  return [`Rule in force since ${shortDay(t.at)}${where}: "${t.text}"`, `  ${numberLine(t, sessions)}`];
}

/** One line for every rule in force: how many, what the user said about them, and how to drop one. */
function countLine(rules: Tracked[]): string[] {
  if (!rules.length) return [];
  const kept = rules.filter((t) => t.verdict?.answer === "keep").length;
  const change = rules.filter((t) => t.verdict?.answer === "change").length;
  const said = kept || change ? ` You kept ${kept}${change ? ` and want ${change} changed` : ""}.` : "";
  return [`Rules in force: ${rules.length}.${said} To drop one, say so in /watchful:mark.`];
}

/**
 * The lines a week review opens with: last week's habit and its question first, then the number for each rule
 * that has one and no answer yet, then one line for all the rules. Only the habit is asked about (ADR-0043
 * item 3). Empty when no review has given a habit or a rule yet.
 */
export function openingLines(all: SavedReview[], sessions: SessionDigest[], userHome = homedir()): string[] {
  const habit = weekHabit(all);
  const rules = rulesInForce(all, userHome);
  return [
    ...(habit ? habitLines(habit, sessions) : []),
    ...rules.filter((t) => !t.verdict && t.measure).flatMap((t) => ruleLines(t, sessions)),
    ...countLine(rules),
  ];
}
