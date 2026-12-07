/**
 * `/watchful:quiet` (docs/ux/README.md, ADR-0035 item 5): pause the in-chat notes for one
 * session or for the rest of today (banners were removed by ADR-0041). Lighter than the kill switch: Watchful keeps
 * watching, so the week review stays current. State lives in ~/.watchful/quiet.json.
 */
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { logFeedback } from "../feedback/index.js";
import { localDay } from "../util/time.js";
import { writeAtomic } from "../util/fs.js";
const KEEP = 50;
const file = (home) => join(home, "quiet.json");
async function read(home) {
    try {
        const s = JSON.parse(await readFile(file(home), "utf8"));
        return { day: s.day, sessions: Array.isArray(s.sessions) ? s.sessions : [] };
    }
    catch {
        return { sessions: [] };
    }
}
export async function isQuiet(home, sessionId, now = new Date()) {
    const s = await read(home);
    return s.day === localDay(now) || (sessionId !== undefined && s.sessions.includes(sessionId));
}
/** Pause nudges for one session, or for today when there is no session or `today` is set. Returns the line to show. */
export async function quiet(home, opts, now = new Date()) {
    const s = await read(home);
    const today = opts.today || !opts.sessionId;
    if (today)
        s.day = localDay(now);
    else
        s.sessions = [...s.sessions.filter((x) => x !== opts.sessionId), opts.sessionId].slice(-KEEP);
    await mkdir(home, { recursive: true });
    await writeAtomic(file(home), JSON.stringify(s));
    await logFeedback(home, { kind: "quiet", scope: today ? "today" : "session" });
    return today
        ? "Watchful is quiet for the rest of today: no handoff, compact, or skill notes. It is back tomorrow."
        : "Watchful is quiet in this session: no handoff, compact, or skill notes. " +
            "For all sessions today: /watchful:quiet today";
}
