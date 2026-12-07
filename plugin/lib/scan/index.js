/**
 * The daily scan: read the last 30 days of sessions and find the routines the user repeats with no skill
 * (src/routines/index.ts). The strongest are parked as skill offers (src/firstrun/index.ts). Read-only on
 * ~/.claude, no model. The saved file's date is how a session start knows a scan ran today.
 */
import { join } from "node:path";
import { buildSession } from "../model/session.js";
import { discoverTranscripts } from "../transcript/index.js";
import { detectSkillCandidates } from "../routines/index.js";
import { writeAtomic } from "../util/fs.js";
import { DAY_MS } from "../util/time.js";
export async function scan(root, sinceDays = 30) {
    const cutoff = Date.now() - sinceDays * DAY_MS;
    const files = (await discoverTranscripts(root)).filter((f) => f.mtimeMs >= cutoff);
    const sessions = [];
    for (const f of files)
        sessions.push(await buildSession(f));
    return {
        generatedAt: new Date().toISOString(),
        sinceDays,
        corpus: { files: files.length, sessions: files.filter((f) => !f.isSubagent).length },
        skillCandidates: await detectSkillCandidates(sessions),
    };
}
/** Save the scan as ~/.watchful/reports/scan-<day>.json; returns its path. */
export async function writeScan(r, outDir) {
    const json = join(outDir, `scan-${r.generatedAt.slice(0, 10)}.json`);
    await writeAtomic(json, JSON.stringify(r, null, 2));
    return json;
}
