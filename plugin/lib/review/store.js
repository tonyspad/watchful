/**
 * Saved reviews (ADR-0041 item 4): one file per `/watchful:review` in ~/.watchful/reviews/self/<day>-<n>.json.
 * `review-input` opens the record with what was asked and the numbers at that moment. The report is read back
 * later from the reviewer's own transcript, which Claude Code keeps beside the session that asked. No model.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { claudeProjectsDir, sessionFile } from "../transcript/index.js";
import { parseJsonl, PRIVATE_FILE, privateDir, readJsonOr, writeAtomic } from "../util/fs.js";
import { DAY_MS, localDay } from "../util/time.js";
import { parseReport } from "./report.js";
const dir = (home) => join(home, "reviews", "self");
const fileOf = (home, id) => join(dir(home), `${id}.json`);
/** Every saved review, oldest first. */
export async function loadReviews(home) {
    const names = (await readdir(dir(home)).catch(() => [])).filter((n) => n.endsWith(".json"));
    const all = await Promise.all(names.map((n) => readJsonOr(join(dir(home), n), null)));
    return all.filter((r) => Boolean(r?.id)).sort((a, b) => a.at.localeCompare(b.at));
}
export const writeReview = (home, r) => writeAtomic(fileOf(home, r.id), `${JSON.stringify(r, null, 2)}\n`);
/** Save a new review under the next free id for its day. Two sessions asking at once get different ids. */
export async function openReview(home, r) {
    await privateDir(dir(home));
    const day = localDay(new Date(r.at));
    for (let n = 1;; n++) {
        const saved = { id: `${day}-${n}`, ...r };
        try {
            await writeFile(fileOf(home, saved.id), `${JSON.stringify(saved, null, 2)}\n`, { flag: "wx", mode: PRIVATE_FILE });
            return saved;
        }
        catch (e) {
            if (e.code !== "EEXIST")
                throw e;
        }
    }
}
function parts(r) {
    return Array.isArray(r?.message?.content) ? r.message.content : [];
}
/** One reviewer transcript as a finished report; undefined while the reviewer is still working. */
function readReport(agentId, jsonl) {
    const recs = parseJsonl(jsonl);
    const last = recs.filter((r) => r.type === "assistant").pop();
    const text = parts(last).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n").trim();
    if (!text || parts(last).some((b) => b.type === "tool_use") || !recs[0]?.timestamp)
        return undefined;
    const first = recs[0].message?.content;
    const asked = /^The user asked: (.*)$/m.exec(typeof first === "string" ? first : "")?.[1] ?? "";
    return { agentId, at: recs[0].timestamp, cwd: recs[0].cwd, asked, text };
}
/** The finished reports of every reviewer that ran under one session, oldest first. */
async function reviewerReports(projectsDir, sessionId) {
    const main = await sessionFile(projectsDir, sessionId);
    if (!main)
        return [];
    const sub = join(dirname(main), sessionId, "subagents");
    const out = [];
    for (const name of await readdir(sub).catch(() => [])) {
        const agentId = /^agent-(.+)\.meta\.json$/.exec(name)?.[1];
        if (!agentId)
            continue;
        const meta = await readJsonOr(join(sub, name), {});
        if (meta.agentType !== "watchful:reviewer")
            continue;
        const found = readReport(agentId, await readFile(join(sub, `agent-${agentId}.jsonl`), "utf8").catch(() => ""));
        if (found)
            out.push(found);
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
}
/** How long a review that was asked for is still looked for, and how far apart two clocks may read. */
const LOOK_DAYS = 7;
const SLACK_MS = 5_000;
/**
 * Read back every finished report not saved yet, for the sessions with a review still waiting and the ones
 * named. A report joins the latest waiting review its session asked for before it started; one with no such
 * review (asked before reviews were saved) gets a record of its own. Returns the reviews that gained a report.
 */
export async function saveReports(home, sessionIds = [], projectsDir = claudeProjectsDir(), now = new Date()) {
    const all = await loadReviews(home);
    const done = new Set(all.map((r) => r.agentId).filter(Boolean));
    const fresh = (r) => !r.agentId && now.getTime() - Date.parse(r.at) < LOOK_DAYS * DAY_MS;
    const sessions = new Set([...all.filter(fresh).map((r) => r.sessionId), ...sessionIds]);
    const gained = [];
    for (const sessionId of sessions) {
        for (const f of await reviewerReports(projectsDir, sessionId)) {
            if (done.has(f.agentId))
                continue;
            const report = parseReport(f.text);
            const asks = all.filter((r) => r.sessionId === sessionId && !r.agentId && Date.parse(r.at) <= Date.parse(f.at) + SLACK_MS);
            let r = asks.pop();
            if (r)
                Object.assign(r, { agentId: f.agentId, report, cwd: r.cwd ?? f.cwd });
            else {
                r = await openReview(home, {
                    at: f.at,
                    sessionId,
                    cwd: f.cwd,
                    scope: report.scope,
                    asked: f.asked,
                    agentId: f.agentId,
                    report,
                });
                all.push(r);
            }
            await writeReview(home, r);
            gained.push(r);
        }
    }
    return gained;
}
