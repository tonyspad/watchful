/**
 * The offer store: what an offer is, the numbers that pace its showings, and reading and writing the files
 * under ~/.watchful/offers/.
 */
import { join } from "node:path";
import { readDirJson, readJsonOr, writeAtomic } from "../util/fs.js";
import { HOME_PROJECT, repoName } from "../util/repo.js";
import { DAY_MS } from "../util/time.js";
/** A parked offer that no moment has surfaced is shown after this long, at the next prompt in its project. */
export const DEADLINE_MS = 7 * DAY_MS;
/** A parked change and its reason are one line each, at most this long: Claude later reads them out. */
export const PARK_MAX_CHARS = { text: 500, why: 300 };
/** An offer that got no answer is shown this many times in all, `DEADLINE_MS` apart, then it stops. */
export const MAX_SHOWN = 2;
/**
 * A skill offer is shown this many times: twice as now, later or never, then once as a plain yes or no
 * (ADR-0053 item 4).
 */
export const SKILL_MAX_SHOWN = 3;
/** A showing of a skill offer with no saved answer after this long is saved as no reply (ADR-0053 item 3). */
export const NO_REPLY_MS = DAY_MS;
export const NO_REPLY = "no reply";
/** The week review's setting. An offer the old stop rule ended reads as off. */
export const modeOf = (o) => o?.mode ?? (o?.status === "refused" ? "off" : "ask");
/** The id of the week review's offer, and how many showings in a row with no review after end it (ADR-0051). */
export const REVIEW_OFFER = "week-review";
export const REVIEW_STOP_AFTER = 3;
export const dir = (home) => join(home, "offers");
const file = (home, id) => join(dir(home), `${id}.json`);
export async function listOffers(home) {
    return (await readDirJson(dir(home))).filter((o) => o && typeof o.id === "string" && Array.isArray(o.shown));
}
/** One offer by id; undefined when there is none. */
export async function readOffer(home, id) {
    return readJsonOr(file(home, id), undefined);
}
export async function save(home, o) {
    await writeAtomic(file(home, o.id), `${JSON.stringify(o, null, 2)}\n`);
}
export const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
export const inFolder = (cwd, folder) => Boolean(cwd) && (cwd === folder || cwd.startsWith(`${folder}/`));
/** Whether an offer still waits for an answer. */
export const isOpen = (o) => o.status === "parked" || o.status === "offered" || o.status === "later";
export const projectOf = (cwd) => repoName(cwd) ?? HOME_PROJECT;
/** Whether a session in `cwd` is somewhere this offer may be shown. */
export function applies(o, cwd) {
    if (o.review)
        return true;
    return o.skill ? o.skill.scope === "user" || o.skill.projects.includes(projectOf(cwd)) : inFolder(cwd, o.project);
}
