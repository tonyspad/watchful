/**
 * Feedback log (docs/ux/README.md "Feedback framework"): each `/watchful:feedback` note, review asked for,
 * `/watchful:quiet` and `/watchful:share` appends one line to ~/.watchful/feedback/events.jsonl. Lines carry
 * counts, never chat text; a `/watchful:feedback` note has no other home, so its line keeps the text. The file
 * may also hold kinds the removed local page wrote (tap, open, view, cta, undo, chat, vote, ask): they are
 * still read and counted in the share export, and nothing writes them now.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readJsonl, writeAtomic } from "../util/fs.js";
import { plural } from "../util/text.js";
import { DAY_MS, localDay } from "../util/time.js";
const file = (home) => join(home, "feedback", "events.jsonl");
/**
 * Appends one event. Never throws: a full disk must not break the command that sent it. False when it was not
 * written.
 */
export async function logFeedback(home, e) {
    try {
        await mkdir(join(home, "feedback"), { recursive: true });
        await appendFile(file(home), `${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`, { mode: 0o600 });
        return true;
    }
    catch {
        return false;
    }
}
/** Every event, oldest first; torn lines are skipped. */
export const readFeedback = (home) => readJsonl(file(home));
export function shareExport(events, now = new Date()) {
    const kinds = {};
    const themes = {};
    for (const e of events) {
        kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
        if (!e.theme)
            continue;
        const row = (themes[`${e.theme}/${e.pattern ?? ""}`] ??= {});
        const key = e.kind === "cta" ? e.cta ?? "cta" : e.kind;
        row[key] = (row[key] ?? 0) + 1;
    }
    const since = events[0]?.at;
    return {
        schemaVersion: 1,
        at: now.toISOString(),
        since,
        days: since ? Math.max(1, Math.ceil((now.getTime() - Date.parse(since)) / DAY_MS)) : 0,
        kinds,
        themes,
        notes: events.filter((e) => e.kind === "note" && e.text).map((e) => ({ at: e.at, text: e.text })),
    };
}
/** Write the export next to the log and say what is in it. */
export async function writeShare(home, now = new Date()) {
    const x = shareExport(await readFeedback(home), now);
    const path = join(home, "feedback", `share-${localDay(now)}.json`);
    await writeAtomic(path, `${JSON.stringify(x, null, 2)}\n`, { mode: 0o600 });
    await logFeedback(home, { kind: "share" });
    const n = Object.values(x.kinds).reduce((a, b) => a + b, 0);
    return {
        path,
        summary: `${plural(n, "event")} over ${plural(x.days, "day")}, counted by kind and by theme, ` +
            `plus ${plural(x.notes.length, "feedback note")} you wrote. No transcripts, prompts, file paths, or chat text.`,
    };
}
