/**
 * What `/watchful:review` hands its reviewer (ADR-0041 item 1): a scope line, what the user asked, and the digest
 * for that scope. No model call. The reviewer only reads, so every number it may need is put here. One session
 * is shown in full (each step with its outcome facts and Claude's closing message). A week is the short view of
 * every session plus 5 in full: the 1 with the largest context and 4 at random. A week also carries the lines
 * its reviewer digests into the report's three parts (ADR-0049): last week's habit and each rule in force, with their
 * numbers before and since, then each skill the user kept, with its loads and the prompts that asked for it and did not
 * load it, then the week's one skill suggestion (ADR-0053 item 5), then the commits made in folders its sessions shared
 * (ADR-0048), then the week's risk lines per project and the file structure check (ADR-0054), then what followed
 * Watchful's handoff notes (ADR-0052), then how often the week review was offered and taken up (ADR-0051). Both end
 * with what saved reviews say (the user's marks, rules already offered) and the lines the report must close on, and the
 * ask is saved so the report can be joined to it later.
 */
import { digestSession, digestWeek, HEAVY_CONTEXT, type SessionDigest } from "../digest/index.js";
import { renderFullSession, renderWeek } from "../digest/render.js";
import type { TranscriptFile } from "../transcript/index.js";
import { DAY_MS, localDay } from "../util/time.js";
import { listOffers, readOffer, REVIEW_OFFER, save } from "../offers/index.js";
import { offerLine } from "./offer.js";
import { earliestNeeded, LOOK_BACK_DAYS, openingLines, typedCount } from "./changes.js";
import { noteLines, notesSince } from "./handoffs.js";
import { earliestKept, keptSkills, skillLines, skillUse } from "./kept.js";
import { historyLines } from "./marks.js";
import { auditFlags } from "../audit/log.js";
import { riskLines } from "./risk.js";
import { sharedLines } from "./cofolder.js";
import { compareLines, weekStats } from "../digest/week.js";
import { checkProjects, projectRoots, structureLines } from "./structure.js";
import { skillSuggestion } from "./suggest.js";
import { redactSecrets } from "../analysis/command.js";
import { loadReviews, openReview, type Numbers, type OfferedFix, type SavedReview } from "./store.js";

/** The token cap on each session of a week shown in full. With the 8k week view: 28k at most. */
const FULL_SESSION_TOKENS = 4_000;
const AT_RANDOM = 4;

type ReviewScope = { kind: "week"; focus: string; short?: boolean } | { kind: "session"; id?: string; focus: string };

const SESSION_ID = /^[0-9a-f]{6,}(-[0-9a-f]+)*$/i;

/**
 * Read what was typed after `/watchful:review`. "week" anywhere asks for the week (`/watchful:week` sends it first); a
 * word that looks like a session id (6 or more hex characters) names a session; with neither, it is the session the
 * command ran in.
 * The words left over are the user's question for the reviewer.
 */
export function reviewScope(asked: string): ReviewScope {
  const words = asked.trim().split(/\s+/).filter(Boolean);
  const rest = (drop: string) => words.filter((w) => w !== drop).join(" ");
  const week = words.find((w) => /^(week|weekly)$/i.test(w));
  if (week) {
    // "short" right after it asks for the week's short view alone, with no session in full (ADR-0058 item 2).
    const short = /^short$/i.test(words[words.indexOf(week) + 1] ?? "");
    const focus = words.filter((w, i) => w !== week && !(short && i === words.indexOf(week) + 1)).join(" ");
    return { kind: "week", focus, ...(short ? { short } : {}) };
  }
  const id = words.find((w) => SESSION_ID.test(w));
  return id ? { kind: "session", id, focus: rest(id) } : { kind: "session", focus: words.join(" ") };
}

/**
 * The sessions of a week to score in full, oldest first, each with why it was picked. No session is picked for
 * looking like trouble: every rule tried for that fired on ordinary work (0 of 20 marked by the first user,
 * 2026-11-15), and a sample tilted toward it would make the review nag.
 */
export function sample(sessions: SessionDigest[], random: () => number): { d: SessionDigest; why: string }[] {
  const left = [...sessions];
  const out: { d: SessionDigest; why: string }[] = [];
  const take = (d: SessionDigest | undefined, why: string) => {
    if (!d) return;
    left.splice(left.indexOf(d), 1);
    out.push({ d, why });
  };
  take([...left].sort((a, b) => b.peakContext - a.peakContext)[0], "the largest context");
  for (let i = 0; i < AT_RANDOM; i++) take(left[Math.floor(random() * left.length)], "picked at random");
  return out.sort((a, b) => (a.d.start ?? "").localeCompare(b.d.start ?? ""));
}

/** A week with fewer sessions than this is not reviewed (ADR-0056 item 3): too little to count anything over. */
const MIN_WEEK_SESSIONS = 3;

/**
 * A review that cannot be written yet. Its message is the whole answer the user reads: what is missing, then the next
 * step.
 */
export class NoReview extends Error {}

const ONE_SESSION = "To review one session now, type /watchful:review inside it.";

function notEnough(sessions: number, day: string): string {
  const seen = sessions === 1 ? "there is 1" : `there are ${sessions}`;
  return [
    "Watchful has not seen enough to review your week yet. " +
      `A week review needs ${MIN_WEEK_SESSIONS} sessions you typed in, and ${seen} since ${day}.`,
    `Next: keep working with Claude, then type /watchful:week again in a few days. ${ONE_SESSION}`,
  ].join("\n");
}

/**
 * What the user typed in a session, leaving out Watchful's own commands: a review asked for in an empty session has
 * nothing to read.
 */
const ownWork = (d: SessionDigest): number =>
  d.prompts.filter(
    (p) => p.kind === "typed" || (p.kind === "command" && !p.local && !p.command?.startsWith("watchful:")),
  ).length;

interface Built {
  lines: string[];
  numbers: Numbers;
  fixes?: OfferedFix[];
  derisk?: boolean;
  /** Offers of kept skills whose file is gone: said in this review, then not listed again (ADR-0056 item 5). */
  gone?: string[];
}

/** The user called the de-risking part not useful this many times: it is left out from then on (ADR-0054 item 8). */
const NOT_USEFUL_CUT = 2;
const DERISK_ASK = "Was the de-risking part useful or not?";

/**
 * A week's de-risking part (ADR-0054): risk lines per project with the fixes on offer, then the file structure
 * check. Nothing once the user has called it not useful twice.
 */
async function derisk(
  home: string,
  saved: SavedReview[],
  weekStart: number,
  now: Date,
  week: SessionDigest[],
): Promise<{ lines: string[]; fixes: OfferedFix[] }> {
  if (saved.filter((r) => r.marks?.derisk === "not useful").length >= NOT_USEFUL_CUT) return { lines: [], fixes: [] };
  const earlier = saved.flatMap((r) => r.fixes ?? []);
  const risk = await riskLines(home, await auditFlags(home), weekStart, { earlier });
  const structure = structureLines(await checkProjects(projectRoots(week), now));
  return { lines: [...risk.lines, ...structure], fixes: risk.fixes };
}

/**
 * The follow-up block for a week: what earlier reviews gave and the skills the user kept (ADR-0047), counted over
 * sessions from before each one started, the one skill suggestion (ADR-0053 item 5), then the week's commits in shared
 * folders (ADR-0048) and what followed its handoff notes (ADR-0052). Reads further back than the week only when
 * something needs it.
 */
async function followUp(
  home: string,
  weekStart: number,
  now: Date,
  week: SessionDigest[],
  files?: TranscriptFile[],
): Promise<Required<Pick<Built, "lines" | "fixes" | "derisk" | "gone">>> {
  const saved = await loadReviews(home);
  const all = saved.filter((r) => r.report);
  const offers = await listOffers(home);
  const kept = await keptSkills(offers);
  // This review is not saved yet, so it is counted here as the one that followed the latest offer.
  const weeks = [...saved.filter((r) => r.scope === "week").map((r) => Date.parse(r.at)), now.getTime()];
  const offered = offerLine(offers.find((o) => o.id === REVIEW_OFFER), weeks);
  const needs = [earliestNeeded(all), earliestKept(kept)].filter((n): n is number => n !== undefined);
  let sessions = week;
  if (needs.length && Math.min(...needs) < weekStart) {
    const from = Math.max(Math.min(...needs), now.getTime() - LOOK_BACK_DAYS * DAY_MS);
    sessions = (await digestWeek(home, new Date(from).toISOString(), files)).sessions;
  }
  const shared = await sharedLines(week, new Date(weekStart), kept);
  const notes = noteLines(await notesSince(home, weekStart, now), week);
  const suggestion = await skillSuggestion(offers, kept.map((k) => skillUse(k, sessions)), week, weekStart, now);
  const safety = await derisk(home, saved, weekStart, now, week);
  const lines = [
    ...openingLines(all, sessions),
    ...skillLines(kept, sessions, now),
    suggestion,
    ...shared,
    ...safety.lines,
    ...notes,
    ...offered,
  ];
  const head =
    "Data points for the report. Digest them into its three parts; keep each number you use exact (ADR-0049):";
  const gone = kept.filter((k) => !k.words).map((k) => k.offer);
  return { lines: [[head, ...lines].join("\n")], fixes: safety.fixes, derisk: safety.lines.length > 0, gone };
}

async function weekInput(
  home: string,
  now: Date,
  random: () => number,
  files?: TranscriptFile[],
  short = false,
): Promise<Built> {
  const day = localDay(new Date(now.getTime() - 6 * DAY_MS));
  const weekStart = new Date(`${day}T00:00`);
  const week = await digestWeek(home, weekStart.toISOString(), files, { previous: true });
  if (week.sessions.length < MIN_WEEK_SESSIONS) throw new NoReview(notEnough(week.sessions.length, day));
  const full = short ? [] : sample(week.sessions, random);
  const opening = await followUp(home, weekStart.getTime(), now, week.sessions, files);
  const numbers: Numbers = {
    since: day,
    sessions: week.sessions.length,
    past200k: week.sessions.filter((d) => d.peakContext > HEAVY_CONTEXT).length,
    compacted: week.sessions.filter((d) => d.compactions > 0).length,
    scored: full.map(({ d }) => d.sessionId),
  };
  const scope = short
    ? `Scope: the week since ${day} (a short review: no session is shown in full, so score from the week's view alone)`
    : `Scope: the week since ${day}`;
  const lines = [scope, ...opening.lines, ...compareLines(weekStats(week, now)), renderWeek(week)];
  const extra = { fixes: opening.fixes, derisk: opening.derisk, gone: opening.gone };
  if (!full.length) return { lines, numbers, ...extra };
  const why = full.map(({ d, why }) => `${d.sessionId.slice(0, 8)} (${why})`).join(", ");
  lines.push(`${full.length} of the ${week.sessions.length} sessions in full, to score: ${why}`);
  lines.push(...full.map(({ d }) => renderFullSession(d, FULL_SESSION_TOKENS)));
  return { lines, numbers, ...extra };
}

async function sessionInput(
  home: string,
  scope: ReviewScope & { kind: "session" },
  current?: string,
  files?: TranscriptFile[],
): Promise<Built> {
  const id = scope.id ?? current;
  if (!id) {
    throw new NoReview(
      "No session to review. Next: type /watchful:review inside a session, or /watchful:week for your last 7 days.",
    );
  }
  const d = await digestSession(home, id, files).catch((e: Error) => {
    throw new NoReview(
      `${e.message} Next: type /watchful:review with nothing after it to review the session you are in, ` +
        "or /watchful:week for your last 7 days.",
    );
  });
  if (!scope.id && !ownWork(d)) {
    throw new NoReview(
      "Nothing has been asked of Claude in this session yet, so there is nothing to review.\n" +
        "Next: work with Claude here first, then type /watchful:review. " +
        "For your last 7 days, type /watchful:review week.",
    );
  }
  const label = scope.id ? `Scope: session ${scope.id}` : "Scope: this session, still in progress";
  const numbers: Numbers = {
    prompts: typedCount(d),
    toolCalls: d.prompts.reduce((n, p) => n + p.calls, 0),
    peakContext: d.peakContext,
    compactions: d.compactions,
  };
  return { lines: [label, renderFullSession(d)], numbers };
}

/**
 * The reviewer's whole input as text. `currentSession` is the session the command ran in; with one, the ask is
 * saved as a review waiting for its report. Throws `NoReview` when there is nothing to review yet: no session
 * matches, nothing was typed, or a week holds under 3 sessions. Nothing is saved then.
 */
export async function reviewInput(
  home: string,
  asked: string,
  currentSession?: string,
  now: Date = new Date(),
  files?: TranscriptFile[],
  random: () => number = Math.random,
): Promise<string> {
  const scope = reviewScope(asked);
  const built =
    scope.kind === "week"
      ? await weekInput(home, now, random, files, scope.short)
      : await sessionInput(home, scope, currentSession, files);
  const focus = scope.focus ? [`The user asked: ${scope.focus}`] : [];
  const history = await historyLines(home, scope.kind, built.derisk ? [DERISK_ASK] : []);
  if (currentSession) {
    const fixes = built.fixes?.length ? { fixes: built.fixes } : {};
    await openReview(home, {
      at: now.toISOString(),
      sessionId: currentSession,
      scope: scope.kind,
      asked: scope.focus,
      numbers: built.numbers,
      ...fixes,
    });
    for (const id of built.gone ?? []) {
      const o = await readOffer(home, id);
      if (o) await save(home, { ...o, fileGone: now.toISOString() });
    }
  }
  // The digest quotes prompts, commands and error lines; a key or a password in one is not handed to the model.
  return redactSecrets([...built.lines, ...focus, ...history].join("\n\n"));
}
