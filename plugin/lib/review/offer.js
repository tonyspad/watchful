/**
 * The week review offers itself (ADR-0051). When 7 days have passed since the last week review (or since
 * Watchful's first run, when there has been none), the next session's first prompt carries one offer to run it.
 * It is one entry in the offer store, so sessions that start together show it once. Any showing waits 7 days
 * for the next. A showing is taken up when a week review was asked for within 7 days of it; the saved reviews
 * are the truth, not what Claude recorded. Three showings in a row not taken up stop the offer for good.
 */
import { readFirstRun } from "../firstrun/index.js";
import { DEADLINE_MS, readOffer, REVIEW_OFFER, REVIEW_STOP_AFTER, save } from "../offers/index.js";
import { DAY_MS } from "../util/time.js";
import { loadReviews } from "./store.js";
/** What followed each showing, oldest first. `weeks` is when each week review was asked for. */
export function outcomes(o, weeks) {
    return o.shown.map((s) => {
        const at = Date.parse(s.at);
        if (weeks.some((w) => w >= at && w - at < DEADLINE_MS))
            return "taken up";
        return s.reply === "no" ? "declined" : "not answered";
    });
}
const stopped = (all) => all.length >= REVIEW_STOP_AFTER && all.slice(-REVIEW_STOP_AFTER).every((x) => x !== "taken up");
/** The offer's id when it is due at this prompt, saved with today's reason; undefined when it is not. */
export async function reviewMoment(home, now = new Date()) {
    const o = await readOffer(home, REVIEW_OFFER);
    const last = o?.shown[o.shown.length - 1];
    if (o?.status === "refused" || (last && now.getTime() - Date.parse(last.at) < DEADLINE_MS))
        return undefined;
    const weeks = (await loadReviews(home)).filter((r) => r.scope === "week").map((r) => Date.parse(r.at));
    const from = weeks.length ? Math.max(...weeks) : Date.parse((await readFirstRun(home))?.startedAt ?? "");
    // No review and no first run gives NaN, which is never due.
    if (!(now.getTime() - from >= DEADLINE_MS))
        return undefined;
    const at = now.toISOString();
    const days = Math.floor((now.getTime() - from) / DAY_MS);
    const why = weeks.length
        ? `the user's last week review was ${days} days ago.`
        : `the user has had Watchful for ${days} days and has not run a week review.`;
    const offer = o ?? {
        schemaVersion: 1, id: REVIEW_OFFER, project: "every project", text: "Run the week review.", why,
        approvedAt: at, parkedAt: at, status: "parked", shown: [], review: true,
    };
    if (stopped(outcomes(offer, weeks))) {
        const note = `stopped: ${REVIEW_STOP_AFTER} offers in a row with no week review after; /watchful:review week still runs it`;
        await save(home, { ...offer, status: "refused", answer: { at, reply: "no", note } });
        return undefined;
    }
    await save(home, { ...offer, why });
    return REVIEW_OFFER;
}
/** One data point for a week review: how often it was offered, and what followed. Nothing when never offered. */
export function offerLine(o, weeks) {
    if (!o?.shown.length)
        return [];
    const all = outcomes(o, weeks);
    const count = (x) => all.filter((y) => y === x).length;
    const end = o.status === "refused" ? ` It stopped offering after ${REVIEW_STOP_AFTER} in a row were not taken up.` : "";
    return [
        `Watchful offered the week review ${all.length} times: ${count("taken up")} taken up (a week review ran within 7 days), ` +
            `${count("declined")} declined, ${count("not answered")} not answered.${end}`,
    ];
}
