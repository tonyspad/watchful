/**
 * Fixes approved on the local page, which has since been removed (ADR-0055 item 1). Kept for earlier installs. Each
 * one's old text is still in ~/.watchful/threads/<id>.json, so `/watchful:undo <id>` can put it back and
 * `/watchful:off` can list it.
 * Nothing writes a new file there; fixes approved since are kept on their review (src/review/marks.ts).
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJsonOr, writeAtomic } from "../util/fs.js";
const dirOf = (home) => join(home, "threads");
const ID_RE = /^t[0-9a-f]{10}$/;
async function load(home, id) {
    if (!ID_RE.test(id))
        return undefined;
    return readJsonOr(join(dirOf(home), `${id}.json`), undefined);
}
/** Every page-era fix still in force, by its id. */
export async function pageFixes(home) {
    const ids = (await readdir(dirOf(home)).catch(() => []))
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.slice(0, -5))
        .sort();
    const out = [];
    for (const id of ids) {
        const s = await load(home, id);
        if (s?.applied && !s.applied.undoneAt)
            out.push({ id, applied: s.applied });
    }
    return out;
}
/** Record that the fix was undone, keeping the rest of its state file as it was. */
export async function markUndone(home, id, at = new Date()) {
    const s = await load(home, id);
    if (!s?.applied)
        return;
    s.applied.undoneAt = at.toISOString();
    s.status = "dismissed";
    await writeAtomic(join(dirOf(home), `${id}.json`), JSON.stringify(s, null, 2));
}
