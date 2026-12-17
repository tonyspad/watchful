/**
 * The weekly moment (ADR-0051, changed by ADR-0058). When 7 days have passed since the last week review (or
 * since Watchful's first run, when there has been none), the next session's first prompt shows the user one
 * note with the week's numbers, counted with no model. What else it carries depends on the week review's
 * setting: `ask` names the commands that run a review, `always` has Claude run one, `off` shows the numbers
 * alone. It is one entry in the offer store, so sessions that start together show it once. Any showing waits 7
 * days for the next. A showing is taken up when a week review was asked for within 7 days of it; the saved
 * reviews are the truth. In `ask`, three showings in a row not taken up turn the setting to `off`.
 */
import { noteNumbers, type WeekStats } from "../digest/week.js";
import { readFirstRun } from "../firstrun/index.js";
import {
  DEADLINE_MS,
  modeOf,
  readOffer,
  REVIEW_OFFER,
  REVIEW_STOP_AFTER,
  save,
  type Offer,
  type ReviewMode,
  type ReviewSize,
} from "../offers/index.js";
import { NEXT, note, type NoteLine } from "../util/note.js";
import { DAY_MS } from "../util/time.js";
import { loadReviews } from "./store.js";

export type Outcome = "taken up" | "declined" | "not answered";

/**
 * What a week review costs the user's plan, in thousands of tokens. Full: counted from 9 saved reviews
 * (42.8k to 62.7k, 2026-12-07). Short: an estimate, the full figure less the 14k of input the 5 sessions in full
 * add (23.6k against 9.8k, counted on one week, 2026-12-07); no short review has been run yet.
 */
const REVIEW_COST: Record<ReviewSize, string> = { full: "about 51k tokens", short: "about 34k tokens" };

const sizeOf = (o: Offer | undefined): ReviewSize => o?.size ?? "full";

/** The sentence that ends the offer history when the setting is no longer `ask`. */
function settingNote(mode: ReviewMode): string {
  if (mode === "off") return " The week review is now off.";
  return mode === "always" ? " It is now set to run every week." : "";
}

/** What followed each showing that offered a review, oldest first. `weeks` is when each week review was asked for. */
export function outcomes(o: Offer, weeks: number[]): Outcome[] {
  return o.shown
    .filter((s) => !s.numbersOnly)
    .map((s) => {
      const at = Date.parse(s.at);
      if (weeks.some((w) => w >= at && w - at < DEADLINE_MS)) return "taken up";
      return s.reply === "no" ? "declined" : "not answered";
    });
}

const stopped = (all: Outcome[]): boolean =>
  all.length >= REVIEW_STOP_AFTER && all.slice(-REVIEW_STOP_AFTER).every((x) => x !== "taken up");

function fresh(now: Date, why = ""): Offer {
  const at = now.toISOString();
  return {
    schemaVersion: 1, id: REVIEW_OFFER, project: "every project", text: "Run the week review.", why,
    approvedAt: at, parkedAt: at, status: "parked", shown: [], review: true,
  };
}

/** The offer's id when the weekly note is due at this prompt, saved with today's reason; undefined when it is not. */
export async function reviewMoment(home: string, now = new Date()): Promise<string | undefined> {
  const o = await readOffer(home, REVIEW_OFFER);
  const last = o?.shown[o.shown.length - 1];
  if (last && now.getTime() - Date.parse(last.at) < DEADLINE_MS) return undefined;
  const weeks = (await loadReviews(home)).filter((r) => r.scope === "week").map((r) => Date.parse(r.at));
  const from = weeks.length ? Math.max(...weeks) : Date.parse((await readFirstRun(home))?.startedAt ?? "");
  // No review and no first run gives NaN, which is never due.
  if (!(now.getTime() - from >= DEADLINE_MS)) return undefined;
  const days = Math.floor((now.getTime() - from) / DAY_MS);
  const why = weeks.length
    ? `the user's last week review was ${days} days ago.`
    : `the user has had Watchful for ${days} days and has not run a week review.`;
  const offer: Offer = { ...(o ?? fresh(now)), why, mode: modeOf(o) };
  if (offer.mode === "ask" && stopped(outcomes(offer, weeks))) {
    const note =
      `stopped: ${REVIEW_STOP_AFTER} offers in a row with no week review after; /watchful:week still runs it`;
    offer.mode = "off";
    offer.answer = { at: now.toISOString(), reply: "no", note };
  }
  await save(home, offer);
  return REVIEW_OFFER;
}

/** Save the week review's setting. Returns the line to show. */
export async function setReview(home: string, mode: ReviewMode, size?: ReviewSize, now = new Date()): Promise<string> {
  const o = (await readOffer(home, REVIEW_OFFER)) ?? fresh(now);
  const next: Offer = { ...o, mode, ...(size ? { size } : {}) };
  // A setting chosen by hand clears a stop, so `ask` and `always` offer again.
  if (next.status === "refused") next.status = "parked";
  await save(home, next);
  switch (mode) {
    case "always":
      return (
        `Saved: a ${sizeOf(next)} week review runs every week (${REVIEW_COST[sizeOf(next)]} each). ` +
        "To stop: /watchful:week off"
      );
    case "off":
      return (
        "Saved: the week review is off. Watchful will not offer or run it. The weekly numbers still show; " +
        "/watchful:quiet today or /watchful:off stops those. To run a review yourself: /watchful:week"
      );
    default:
      return "Saved: Watchful offers the week review once a week and runs it only when you ask.";
  }
}

/**
 * The weekly note: the line the hook shows the user, and what Claude is told, if anything. `stats` is the
 * week's saved counts; without them the note says how long it has been.
 */
export function weeklyNote(o: Offer, stats: WeekStats | undefined, bin: string): { message: string; context?: string } {
  const mode = modeOf(o);
  const size = sizeOf(o);
  // With the week's numbers the note is a short report; without them it says how long it has been.
  const counted = stats && stats.sessions ? stats : undefined;
  const headline = counted
    ? "your last 7 days."
    : o.why
        .replace(/^the user's/, "your")
        .replace(/^the user has had (.*) and has not/, "you have had $1 and have not");
  const say = (...lines: NoteLine[]) => note(headline, ...(counted ? noteNumbers(counted) : []), ...lines);
  if (mode === "off") return { message: say([NEXT, "for a review of the week, /watchful:week"]) };
  if (mode === "always") {
    return {
      message: say(
        [NEXT, `Claude runs your weekly review after this reply (${size}, ${REVIEW_COST[size]}).`],
        ["To stop", "/watchful:week off"],
      ),
      context: [
        "Watchful: the user chose a week review every week, and one is due.",
        "Do the user's request first. " +
          `Then load the skill watchful:review with the argument: week${size === "short" ? " short" : ""}`,
        `If it will not load, ask them to type /watchful:week${size === "short" ? " short" : ""}`,
      ].join("\n"),
    };
  }
  return {
    message: say(
      [
        NEXT,
        `for a review, /watchful:week (${REVIEW_COST.full}) or /watchful:week short (${REVIEW_COST.short}).`,
      ],
      ["Or", "every week without asking, /watchful:week always. Never, /watchful:week off."],
    ),
    context: [
      "Watchful showed the user a note with their week's numbers and the commands for a week review. Do not repeat it.",
      "Only if a later message of theirs answers it: yes, load the skill watchful:review with the argument: week",
      `(short: week short. always: week always.) no or off, run: ${bin} week off`,
    ].join("\n"),
  };
}

/** One data point for a week review: how often it was offered, and what followed. Nothing when never offered. */
export function offerLine(o: Offer | undefined, weeks: number[]): string[] {
  if (!o) return [];
  const all = outcomes(o, weeks);
  if (!all.length) return [];
  const count = (x: Outcome) => all.filter((y) => y === x).length;
  const end = settingNote(modeOf(o));
  return [
    `Watchful offered the week review ${all.length} times: ` +
      `${count("taken up")} taken up (a week review ran within 7 days), ` +
      `${count("declined")} declined, ${count("not answered")} not answered.${end}`,
  ];
}
