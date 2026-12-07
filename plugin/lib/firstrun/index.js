/**
 * First run and the start of each session (docs/ux/README.md, "The journey"). The plugin's SessionStart hook asks
 * `sessionStart` what to do: on the very first session it shows one line and starts the 30-day backfill; later,
 * it refreshes a scan older than a day so skill suggestions keep up. The backfill is the zero-token scan
 * (about 9 s for 30 days on the first user's Mac), so it runs right away in a detached process with no idle wait.
 */
import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { scan, writeScan } from "../scan/index.js";
import { parkSkillIdeas } from "../offers/index.js";
import { claudeProjectsDir } from "../transcript/index.js";
import { isOff } from "../off/index.js";
import { readJsonOr, writeAtomic } from "../util/fs.js";
/**
 * What a new user reads once, at their first session: one line per thing Watchful does, each with the command
 * to type or the moment it happens (ADR-0056 item 1). Shown to the user only, so it costs no tokens.
 */
export const FIRST_RUN_LINE = [
    "Watchful is on. It reads your Claude sessions on this machine and sends nothing anywhere. What it does:",
    "- Reviews how you work with Claude. Type /watchful:review week for your last 7 days, or /watchful:review for the session you are in.",
    "- Turns something you keep repeating into a skill. It offers when it sees one, or type /watchful:skill right after the work.",
    "- Keeps sessions from growing costly. When one gets large, Claude suggests a handoff note or a /compact line. Nothing to type.",
    "- Checks your projects for risks, such as keys saved in git or no backup copy. It is part of every week review.",
    "To pause its notes: /watchful:quiet. To turn it off: /watchful:off.",
].join("\n");
/** A scan older than this is refreshed at the next session start. */
export const RESCAN_MS = 24 * 60 * 60_000;
/** How long an unfinished backfill is left alone before a session start tries the scan again. */
export const BACKFILL_GRACE_MS = 10 * 60_000;
const firstRunPath = (home) => join(home, "first-run.json");
export async function readFirstRun(home) {
    return readJsonOr(firstRunPath(home), null);
}
async function writeFirstRun(home, r) {
    await mkdir(home, { recursive: true });
    await writeAtomic(firstRunPath(home), `${JSON.stringify(r, null, 2)}\n`);
}
/** When the newest scan report was written; null when there is none. */
async function lastScanAt(home) {
    const dir = join(home, "reports");
    const files = (await readdir(dir).catch(() => [])).filter((f) => /^scan-.*\.json$/.test(f)).sort();
    if (!files.length)
        return null;
    return (await stat(join(dir, files[files.length - 1]))).mtimeMs;
}
/** What a new session should do. Records the first run before returning, so two sessions starting together show the line once. */
export async function sessionStart(home, now = new Date()) {
    if (await isOff(home))
        return {};
    const first = await readFirstRun(home);
    if (!first) {
        await writeFirstRun(home, { startedAt: now.toISOString() });
        return { message: FIRST_RUN_LINE, job: "first-run" };
    }
    // The backfill is still running; a second scan beside it would only repeat it.
    if (!first.scannedAt && now.getTime() - Date.parse(first.startedAt) < BACKFILL_GRACE_MS)
        return {};
    const last = await lastScanAt(home);
    return last === null || now.getTime() - last >= RESCAN_MS ? { job: "scan" } : {};
}
/** The 30-day scan: park the routines with no skill as skill offers, and save the scan. */
export async function scanAndSave(home, days = 30) {
    const result = await scan(claudeProjectsDir(), days);
    const offers = await parkSkillIdeas(home, result.skillCandidates);
    return { result, offers, file: await writeScan(result, join(home, "reports")) };
}
/** The first-run job: the backfill. */
export async function firstRun(home) {
    const prior = (await readFirstRun(home)) ?? { startedAt: new Date().toISOString() };
    const { result } = await scanAndSave(home);
    const done = { ...prior, scannedAt: result.generatedAt, sessions: result.corpus.sessions };
    await writeFirstRun(home, done);
    return done;
}
