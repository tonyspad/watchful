/**
 * The user's side of a saved review (ADR-0041 item 4): one verdict on the whole review and any score they disagreed
 * with (ADR-0043 item 1), a yes or no on the offered rule, and what the next review is told about both. A yes adds the
 * rule through `saveFix`, so `/watchful:undo <review id>` takes it out again. No model: Claude turns the user's words
 * into the marks.
 */
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { askRulesFor, fileMapFor, planLine, saveFix, undoFix, type FixPlan } from "../fixes/index.js";
import { auditFlags } from "../audit/log.js";
import { repoRoot } from "../util/repo.js";
import { capitalize, clip, plural } from "../util/text.js";
import { localDay } from "../util/time.js";
import { rulesInForce, verdictOn, weekHabit } from "./changes.js";
import { SCORERS, type Level } from "./report.js";
import {
  loadReviews,
  writeReview,
  type Marks,
  type OfferedFix,
  type Overall,
  type SavedReview,
  type ScoreMark,
  type Verdict,
} from "./store.js";

/** The user's answer on a habit or a rule, with the id of the review that gave it. */
interface VerdictInput {
  review: string;
  on: Verdict["on"];
  answer: Verdict["answer"];
  tried?: boolean;
  why?: string;
}

/** What `watchful mark --save` reads on stdin. */
export interface MarkInput {
  review?: string;
  said?: string;
  /** The user's verdict on the review as a whole. Left out when their words gave none. */
  overall?: Overall;
  /** Only the scores the user named. */
  scores?: ScoreMark[];
  answers?: Marks["answers"];
  /** yes: add the offered rule. no: refuse it. by-hand: it is already in the file, added outside Watchful. */
  rule?: "yes" | "no" | "by-hand";
  note?: string;
  /** Keep, change or drop, on last week's habit and on rules in force. */
  verdicts?: VerdictInput[];
  /** A yes or no on a fix the review offered with its risk lines, by its number (ADR-0054 item 5). */
  fixes?: { n: number; answer: "yes" | "no" }[];
  /** Whether the week's de-risking part was useful (ADR-0054 item 8). */
  derisk?: "useful" | "not useful";
}

const MARKS = ["agree", "disagree", "unsure"];
const OVERALL: Record<Overall, string> = { right: "right", partly: "partly right", wrong: "wrong" };
const LEVELS: Level[] = ["met", "partly", "missed", "none"];
const day = (iso: string): string => localDay(new Date(iso));

/** The newest review that has a report: the one named, else this session's, else any. */
export function pickReview(all: SavedReview[], id?: string, sessionId?: string): SavedReview | undefined {
  const withReport = all.filter((r) => r.report);
  if (id) return withReport.find((r) => r.id === id);
  return withReport.filter((r) => r.sessionId === sessionId).pop() ?? withReport.pop();
}

/** Why a mark cannot be saved against this review, or undefined when it fits one of its scores. */
function misfit(r: SavedReview, m: ScoreMark): string | undefined {
  if (!SCORERS.includes(m.scorer)) return `"${m.scorer}" is not a scorer (${SCORERS.join(", ")})`;
  if (!MARKS.includes(m.mark)) return `"${m.mark}" is not a mark (${MARKS.join(", ")})`;
  if (m.level && !LEVELS.includes(m.level)) return `"${m.level}" is not a level (${LEVELS.join(", ")})`;
  const scores = r.report?.scores ?? [];
  const hit = scores.find(
    (s) => s.scorer === m.scorer && (!s.session || Boolean(m.session && s.session.startsWith(m.session.slice(0, 6)))),
  );
  if (hit) return undefined;
  const sessions = [...new Set(scores.map((s) => s.session).filter(Boolean))];
  if (sessions.length) return `no ${m.scorer} score for session "${m.session ?? ""}" (scored: ${sessions.join(", ")})`;
  return `this review has no ${m.scorer} score`;
}

/**
 * The instructions file a rule names, as a full path; undefined when it is not a CLAUDE.md Watchful may write.
 * The path comes from the reviewer's report, so it is held to three places: ~/.claude, the folder the review ran
 * in, and a git repo below the home folder (a week review can name another project's file).
 */
export function ruleFile(file: string, cwd: string | undefined, userHome: string): string | undefined {
  if (!/^CLAUDE(\.local)?\.md$/.test(basename(file))) return undefined;
  const full = fullPath(file, cwd, userHome);
  if (!full) return undefined;
  const folder = dirname(full);
  const inReviewFolder = Boolean(cwd) && (folder === resolve(cwd!) || folder.startsWith(`${resolve(cwd!)}/`));
  const inOwnRepo = full.startsWith(`${userHome}/`) && repoRoot(folder, userHome) !== undefined;
  return folder === join(userHome, ".claude") || inReviewFolder || inOwnRepo ? full : undefined;
}

function fullPath(file: string, cwd: string | undefined, userHome: string): string | undefined {
  if (file.startsWith("~/")) return join(userHome, file.slice(2));
  if (isAbsolute(file)) return resolve(file);
  return cwd ? resolve(cwd, file) : undefined;
}

/** Act on the user's answer to the offered rule; returns the line to show them. */
async function decide(r: SavedReview, input: MarkInput, userHome: string, at: string): Promise<string> {
  const rule = r.report?.rule;
  if (!rule) return "This review offered no rule, so none was added.";
  if (r.decision?.status === "applied" && !r.decision.applied?.undoneAt) {
    return `That rule is already in ${r.decision.applied?.file ?? rule.file}.`;
  }
  if (input.rule === "no") {
    r.decision = { at, status: "refused", note: input.note };
    return "Rule not added. It will not be offered again.";
  }
  if (input.rule === "by-hand") {
    r.decision = { at, status: "applied", byHand: true, note: input.note };
    return `Recorded: the rule is in ${rule.file}, added by hand. Watchful cannot undo that one.`;
  }
  const file = ruleFile(rule.file, r.cwd, userHome);
  if (!file) {
    return "Rule not added: Watchful only writes to a CLAUDE.md in ~/.claude or in one of your projects, " +
      `and the review named "${rule.file}".`;
  }
  const plan = await planLine(file, `- ${rule.text.replace(/\s+/g, " ")}`);
  if (!plan.lines.length) {
    r.decision = { at, status: "applied", byHand: true, note: input.note };
    return `That line is already in ${file}. Nothing was changed.`;
  }
  r.decision = { at, status: "applied", note: input.note, applied: await saveFix(plan, new Date(at)) };
  return `Added to ${file}:\n  ${plan.lines[0]}\nTo take it out: /watchful:undo ${r.id}`;
}

const ANSWERS = ["keep", "change", "drop"];

/** Why an answer cannot be saved, or undefined when it names a habit or a rule that is waiting for one. */
function verdictMisfit(all: SavedReview[], marked: SavedReview, v: VerdictInput, userHome: string): string | undefined {
  if (!ANSWERS.includes(v.answer)) return `"${v.answer}" is not an answer (${ANSWERS.join(", ")})`;
  if (v.on === "habit") {
    // The newest week habit, or the one the marked week review asked about (its own habit is newer by then).
    const habits = [weekHabit(all), weekHabit(all, marked)].map((t) => t?.review.id);
    return habits.includes(v.review) ? undefined : `review "${v.review}" did not give the habit being followed`;
  }
  if (v.on !== "rule") return `"${v.on as string}" is not a habit or a rule`;
  return rulesInForce(all, userHome).some((t) => t.review.id === v.review)
    ? undefined
    : `review "${v.review}" has no rule in force`;
}

/** Take a dropped rule out of its file when Watchful put it there; otherwise say where the user finds it. */
async function dropRule(r: SavedReview, at: string): Promise<string> {
  const rule = r.report!.rule!;
  const a = r.decision?.applied;
  if (!a) {
    return (
      "Saved as dropped. Watchful did not add this line, " +
      `so delete it yourself from ${rule.file}:\n  ${rule.text}`
    );
  }
  const res = await undoFix(a);
  if (!res.ok) return `Saved as dropped, but the line is still in ${a.file}: ${res.why}`;
  a.undoneAt = at;
  return `Rule dropped. ${a.file} has its old text back.`;
}

/** Save one answer on the review that gave the habit or the rule; returns the line to show the user. */
/** What is said back about whether the user tried a habit; nothing when they did not say. */
function triedNote(tried: boolean | undefined): string {
  if (tried === undefined) return "";
  return tried ? " You tried it." : " You did not try it.";
}

async function answer(r: SavedReview, v: VerdictInput, at: string): Promise<string> {
  const verdict: Verdict = {
    at,
    on: v.on,
    answer: v.answer,
    ...(v.tried === undefined ? {} : { tried: v.tried }),
    ...(v.why ? { why: v.why } : {}),
  };
  r.verdicts = [...(r.verdicts ?? []).filter((x) => x.on !== v.on), verdict];
  if (v.on === "habit") {
    const tried = triedNote(v.tried);
    if (v.answer === "drop") return `Saved: habit dropped.${tried} It will not be offered again.`;
    return v.answer === "keep"
      ? `Saved: you are keeping the habit.${tried}`
      : `Saved: the habit needs changing.${tried} The next review is told why.`;
  }
  if (v.answer === "drop") return dropRule(r, at);
  if (v.answer === "keep") return "Saved: the rule stays.";
  return (
    `Saved: the rule needs changing. The line in ${r.decision?.applied?.file ?? r.report!.rule!.file} ` +
    "is left as it is, and the next review is told why."
  );
}

/** The plan for a fix, drafted again against the file as it is now. */
async function replan(home: string, f: OfferedFix, userHome: string): Promise<FixPlan> {
  if (f.kind === "ask-rules") return askRulesFor(f.patterns ?? [], { userHome });
  const hashes = new Set(f.flags ?? []);
  const flags = (await auditFlags(home)).filter((x) => hashes.has(x.hash));
  return fileMapFor(home, flags, f.root, { userHome });
}

const FIX_NAME: Record<OfferedFix["kind"], string> = { "file-map": "file map", "ask-rules": "ask-first rules" };

/** The id `/watchful:undo` takes for a fix a review offered. */
const fixId = (r: SavedReview, f: OfferedFix): string => `${r.id}-fix${f.n}`;

/** Act on a yes or no to one offered fix; returns the lines to show the user. */
async function decideFix(
  home: string,
  r: SavedReview,
  n: number,
  answer: "yes" | "no",
  userHome: string,
  at: string,
): Promise<string> {
  const f = r.fixes?.find((x) => x.n === n);
  if (!f) return `Review ${r.id} offered no fix ${n}.`;
  if (f.applied && !f.applied.undoneAt) return `Fix ${n} is already in ${f.applied.file}.`;
  Object.assign(f, { answer, at });
  if (answer === "no") return `Fix ${n} not added. It will not be offered again.`;
  const plan = await replan(home, f, userHome);
  if (!plan.lines.length || plan.after === plan.before) {
    delete f.answer;
    return `Fix ${n} not added: ${plan.file} already has it, or the files it named have moved. Nothing was changed.`;
  }
  f.applied = await saveFix(plan, new Date(at));
  return [
    `Added the ${FIX_NAME[f.kind]} to ${plan.file}:`,
    ...plan.lines.map((l) => `  ${l}`),
    `To take it out: /watchful:undo ${fixId(r, f)}`,
  ].join("\n");
}

/** How many of the reviews the user gave a verdict on they called right. Empty before the first verdict. */
function tally(all: SavedReview[]): string {
  const judged = all.filter((r) => r.marks?.overall);
  if (!judged.length) return "";
  const right = judged.filter((r) => r.marks?.overall === "right").length;
  return `You called ${right} of ${plural(judged.length, "marked review")} right.`;
}

const scoreKey = (m: ScoreMark): string => `${(m.session ?? "").slice(0, 6)} ${m.scorer}`;

/**
 * Earlier marks with the new ones added: a later verdict or score mark takes the place of the earlier one, and words
 * are kept.
 */
function merged(old: Marks | undefined, input: MarkInput, at: string): Marks {
  const fresh = new Set((input.scores ?? []).map(scoreKey));
  const scores = [...(old?.scores ?? []).filter((m) => !fresh.has(scoreKey(m))), ...(input.scores ?? [])];
  const said = [old?.said, old?.said?.includes(input.said ?? "") ? "" : input.said].filter(Boolean).join("\n");
  const answers = { ...old?.answers, ...input.answers };
  const overall = input.overall ?? old?.overall;
  const derisk = input.derisk ?? old?.derisk;
  const kept = { ...(overall ? { overall } : {}), ...(derisk ? { derisk } : {}) };
  return { at, said, ...kept, scores, ...(Object.keys(answers).length ? { answers } : {}) };
}

/** What was just saved, in words: the verdict, then the scores named, or the words alone. */
function savedLine(r: SavedReview, input: MarkInput): string {
  const scores = input.scores ?? [];
  const n = (mark: string) => scores.filter((m) => m.mark === mark).length;
  const what = [
    input.overall && `you called it ${OVERALL[input.overall]}`,
    input.derisk && `the de-risking part was ${input.derisk}`,
    scores.length && `${n("agree")} agree, ${n("disagree")} disagree, ${n("unsure")} not sure on the scores you named`,
  ].filter(Boolean);
  return `Saved on review ${r.id}: ${what.join("; ") || "your words"}.`;
}

/** Save the user's marks on a review and act on their answer to its rule. Returns what to show them. */
export async function markReview(
  home: string,
  input: MarkInput,
  sessionId?: string,
  userHome = homedir(),
  now = new Date(),
): Promise<string> {
  const all = await loadReviews(home);
  const r = pickReview(all, input.review, sessionId);
  if (!r) {
    return input.review
      ? `No saved review has the id ${input.review}. Nothing was saved. To see the review to mark: /watchful:mark`
      : "There is no saved review to mark yet. Run /watchful:review first.";
  }
  const scores = input.scores ?? [];
  const verdicts = input.verdicts ?? [];
  const overall =
    input.overall && !(input.overall in OVERALL)
      ? `"${input.overall}" is not a verdict (${Object.keys(OVERALL).join(", ")})`
      : "";
  const derisk =
    input.derisk && !["useful", "not useful"].includes(input.derisk)
      ? `"${input.derisk}" is not useful or not useful`
      : "";
  const bad = [
    overall,
    derisk,
    ...scores.map((m) => misfit(r, m)),
    ...verdicts.map((v) => verdictMisfit(all, r, v, userHome)),
  ].filter(Boolean);
  if (bad.length) return `Nothing was saved: ${bad.join("; ")}.`;
  const at = now.toISOString();
  const out: string[] = [];
  const touched = new Set<SavedReview>([r]);
  if (scores.length || input.said || input.answers || input.overall || input.derisk) {
    r.marks = merged(r.marks, input, at);
    out.push(savedLine(r, input));
  }
  if (input.rule) out.push(await decide(r, input, userHome, at));
  for (const f of input.fixes ?? []) out.push(await decideFix(home, r, f.n, f.answer, userHome, at));
  for (const v of verdicts) {
    const target = all.find((x) => x.id === v.review)!;
    out.push(await answer(target, v, at));
    touched.add(target);
  }
  if (!out.length) return "Nothing to save: no verdict, no words and no answer on a habit or a rule.";
  for (const x of touched) await writeReview(home, x);
  return [...out, tally(all)].filter(Boolean).join("\n");
}

/** Reviews whose rule Watchful added and can still take out. */
export const undoable = (all: SavedReview[]): SavedReview[] =>
  all.filter((r) => r.decision?.applied && !r.decision.applied.undoneAt);

/** Each fix a review offered that Watchful added and can still take out, with the id that undoes it. */
export const undoableFixes = (all: SavedReview[]): { id: string; fix: OfferedFix }[] =>
  all.flatMap((r) =>
    (r.fixes ?? []).filter((f) => f.applied && !f.applied.undoneAt).map((f) => ({ id: fixId(r, f), fix: f })),
  );

/**
 * Take out the rule a review added, or one of its fixes (`<review id>-fix<n>`); undefined when no review has that id.
 */
export async function undoRule(home: string, id: string, now = new Date()): Promise<string | undefined> {
  const all = await loadReviews(home);
  const fix = /^(.+)-fix(\d+)$/.exec(id);
  const r = all.find((x) => x.id === (fix ? fix[1] : id));
  if (!r) return undefined;
  const a = fix ? r.fixes?.find((f) => f.n === Number(fix[2]))?.applied : r.decision?.applied;
  if (!a || a.undoneAt) return "There is nothing to undo.";
  const res = await undoFix(a);
  if (!res.ok) return res.why;
  a.undoneAt = now.toISOString();
  await writeReview(home, r);
  return `Undone. ${a.file} has its old text back.`;
}

function ruleStatus(r: SavedReview): string {
  const d = r.decision;
  if (!d) return `offered ${day(r.at)}, not answered`;
  if (d.status === "refused") return `refused ${day(d.at)}`;
  if (d.applied?.undoneAt) return `added ${day(d.at)}, then taken out by the user`;
  const v = verdictOn(r, "rule");
  if (v?.answer === "drop") return `added ${day(d.at)}, dropped by the user ${day(v.at)}`;
  if (v?.answer === "change") {
    return `in force since ${day(d.at)}; the user wants it changed${v.why ? `: "${v.why}"` : ""}`;
  }
  return `in force since ${day(d.at)}${v ? ", kept by the user" : ""}`;
}

function disagreedLine(r: SavedReview, m: ScoreMark): string {
  const s = r.report?.scores.find(
    (x) => x.scorer === m.scorer && (!x.session || x.session.startsWith((m.session ?? "").slice(0, 6))),
  );
  const where = s?.name ? ` for ${s.name}` : "";
  const user = [m.level && m.level !== "none" ? m.level : "", m.why ?? ""].filter(Boolean).join(": ");
  return (
    `- ${day(r.at)}, ${capitalize(m.scorer)}${where}: ` +
    `you wrote "${s?.level ?? "?"}. ${clip(s?.why ?? "", 140)}". The user: ${user || "disagreed"}`
  );
}

/** What the user said about one habit, for the next reviewer; undefined when they kept it or have not answered. */
function habitVerdictLine(r: SavedReview): string | undefined {
  const v = verdictOn(r, "habit");
  if (!v || v.answer === "keep" || !r.report?.habit) return undefined;
  const what = v.answer === "drop" ? "dropped" : "wants it changed";
  return `- "${clip(r.report.habit, 140)}": ${what} ${day(v.at)}${v.why ? `: "${v.why}"` : ""}`;
}

const hasInput = (r: SavedReview): boolean => Boolean(r.asked || r.marks?.said || r.marks?.answers);

/** What the user said about the last week review, for the next one to open with. */
function lastWeekLines(weeks: SavedReview[]): string[] {
  const last = weeks.filter(hasInput).pop();
  if (!last) return [];
  const a = last.marks?.answers ?? {};
  const said = [
    last.asked && `asked "${last.asked}"`,
    last.marks?.said && `said "${last.marks.said}"`,
    a.best && `best session: ${a.best}`,
    a.worst && `worst session: ${a.worst}`,
    a.wanted && `wanted and did not get: ${a.wanted}`,
  ].filter(Boolean);
  const overall = last.marks?.overall ? ` They called it ${OVERALL[last.marks.overall]}.` : "";
  return [
    `About the last week review (${day(last.at)}) the user ${said.join("; ")}.${overall}`,
    "Open the report with one line on this, before anything else.",
  ];
}

/** A review the user called partly right or wrong, with their words, for the next reviewer. */
function notRightLine(r: SavedReview): string {
  return (
    `- ${day(r.at)}, a ${r.scope} review: the user called it ${OVERALL[r.marks!.overall!]}` +
    `${r.marks?.said ? `: "${clip(r.marks.said, 200)}"` : ""}`
  );
}

const DISAGREED_SHOWN = 10;
const NOT_RIGHT_SHOWN = 5;

/**
 * What the next reviewer is told from saved reviews: the reviews the user did not call right, the readings they
 * disagreed with, every rule already offered, the habits they turned down, what they said about the last week, and the
 * lines the report must end on.
 * `ask` adds a question to a week's closing line.
 */
export async function historyLines(home: string, scope: "session" | "week", ask: string[] = []): Promise<string[]> {
  const all = (await loadReviews(home)).filter((r) => r.report);
  const out: string[] = [];
  const notRight = all.filter((r) => r.marks?.overall && r.marks.overall !== "right").map(notRightLine);
  if (notRight.length) {
    out.push(
      [
        "Reviews the user did not call right. Do not make the same miss again.",
        ...notRight.slice(-NOT_RIGHT_SHOWN),
      ].join("\n"),
    );
  }
  const disagreed = all.flatMap((r) =>
    (r.marks?.scores ?? []).filter((m) => m.mark === "disagree").map((m) => disagreedLine(r, m)),
  );
  if (disagreed.length) {
    out.push(
      [
        "Readings the user disagreed with. Their marks outrank yours: do not repeat these.",
        ...disagreed.slice(-DISAGREED_SHOWN),
      ].join("\n"),
    );
  }
  const rules = all
    .filter((r) => r.report?.rule)
    .map((r) => `- "${r.report!.rule!.text}" (${r.report!.rule!.file}): ${ruleStatus(r)}`);
  if (rules.length) {
    out.push(["Rules already offered. Do not offer any of these again, in other words either.", ...rules].join("\n"));
  }
  const habits = all.map(habitVerdictLine).filter(Boolean);
  if (habits.length) {
    out.push(
      [
        "Habits the user turned down. Do not give a dropped one again; give a changed one only in its changed form.",
        ...habits,
      ].join("\n"),
    );
  }
  const weeks = all.filter((r) => r.scope === "week");
  if (scope === "week") out.push(...[lastWeekLines(weeks).join("\n")].filter(Boolean));
  const closing: string[] = [];
  if (scope === "week") {
    closing.push(["Your turn: right, partly right, or wrong? Anything it missed?", ...ask].join(" "));
  }
  closing.push(
    'To mark this review: /watchful:mark <your words>, such as "right, yes add it" or "partly: it missed X".',
  );
  closing.push("To read it as a page: /watchful:page");
  // Sonnet left these out in 2 of 2 dry runs (2026-12-06); stating the count did not fix it.
  const head =
    "End the report with these lines, exactly as written. " +
    `Copy all ${closing.length}; write no closing line of your own:`;
  out.push([head, ...closing].join("\n"));
  return out;
}
