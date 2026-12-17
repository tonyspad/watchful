/**
 * The activity log: what Watchful flagged, offered and moved. Append-only, one JSONL file per day under
 * ~/.watchful/audit/. Each entry is `{ ts, hash, kind, ...payload }`. `hash` is the entry's id: a saved review
 * or fix uses it to point back at the flag it came from.
 *
 * This is a record for the user and for Watchful's own reviews. It is not proof against tampering: nothing
 * signs it. Entries written before version 0.3.0 also carry `seq` and `prev`, from a hash chain that was dropped
 * because hook processes writing in the same moment forked it (ADR-0063 item 6). Readers ignore both fields.
 */
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { appendPrivate } from "../util/fs.js";
function parseEntry(line) {
    try {
        return JSON.parse(line);
    }
    catch {
        return null;
    }
}
/** Whether a file ends mid-line: a crash during an append left an entry unfinished. */
async function endsMidLine(file) {
    const fh = await open(file, "r").catch(() => null);
    if (!fh)
        return false;
    try {
        const size = (await fh.stat()).size;
        if (!size)
            return false;
        const last = Buffer.alloc(1);
        await fh.read(last, 0, 1, size - 1);
        return last[0] !== 0x0a;
    }
    finally {
        await fh.close();
    }
}
export class AuditLog {
    dir;
    constructor(dir) {
        this.dir = dir;
    }
    async append(kind, payload) {
        const ts = new Date().toISOString();
        const body = { kind, ...payload };
        const hash = createHash("sha256").update(`${ts}\n${JSON.stringify(body)}\n${randomUUID()}`).digest("hex");
        const entry = { ts, hash, ...body };
        const file = join(this.dir, `${ts.slice(0, 10)}.jsonl`);
        // Start on a fresh line after an unfinished one, so the new entry is not glued to it.
        const lead = (await endsMidLine(file)) ? "\n" : "";
        await appendPrivate(file, `${lead}${JSON.stringify(entry)}\n`);
        return entry;
    }
    /** Every entry, oldest first. An unfinished line is skipped. */
    async entries() {
        const files = (await readdir(this.dir).catch(() => [])).filter((f) => f.endsWith(".jsonl")).sort();
        const out = [];
        for (const f of files) {
            for (const line of (await readFile(join(this.dir, f), "utf8")).split("\n")) {
                const e = line.trim() ? parseEntry(line) : null;
                if (e)
                    out.push(e);
            }
        }
        return out;
    }
}
/** Every flag in the activity log under `home`, oldest first. */
export async function auditFlags(home) {
    const all = await new AuditLog(join(home, "audit")).entries();
    return all.filter((e) => e.kind === "flag");
}
