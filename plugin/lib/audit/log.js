/**
 * Hash-chained, append-only audit log. One JSONL file per day under ~/.watchful/audit/.
 * Each entry: {seq, ts, prev, hash, ...payload}. hash = sha256(prev + canonical(payload) + ts).
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
function canonical(obj) {
    if (obj === null || typeof obj !== "object")
        return JSON.stringify(obj);
    if (Array.isArray(obj))
        return `[${obj.map(canonical).join(",")}]`;
    const o = obj;
    return `{${Object.keys(o)
        .filter((k) => o[k] !== undefined)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
        .join(",")}}`;
}
/** Entries are small; the head is always inside the last few kilobytes of a day file. */
const TAIL_BYTES = 64 * 1024;
function parseEntry(line) {
    try {
        return JSON.parse(line);
    }
    catch {
        return null;
    }
}
/** The end of a file: its last `TAIL_BYTES`, and whether it ends mid-line (a crash during an append). */
async function tailOf(file) {
    const fh = await open(file, "r").catch(() => null);
    if (!fh)
        return { text: "", torn: false };
    try {
        const size = (await fh.stat()).size;
        const len = Math.min(size, TAIL_BYTES);
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, size - len);
        const text = buf.toString("utf8");
        return { text, torn: text.length > 0 && !text.endsWith("\n") };
    }
    finally {
        await fh.close();
    }
}
/**
 * A torn last line is an entry that never finished: nothing chains from it, so the head is the last entry that
 * parses, and verify skips torn lines.
 */
export class AuditLog {
    dir;
    constructor(dir) {
        this.dir = dir;
    }
    async head() {
        await mkdir(this.dir, { recursive: true });
        const files = (await readdir(this.dir)).filter((f) => f.endsWith(".jsonl")).sort();
        for (let i = files.length - 1; i >= 0; i--) {
            const lines = (await tailOf(join(this.dir, files[i]))).text.split("\n");
            for (let j = lines.length - 1; j >= 0; j--) {
                const last = lines[j].trim() ? parseEntry(lines[j]) : null;
                if (last)
                    return { seq: last.seq, hash: last.hash };
            }
        }
        return { seq: 0, hash: "genesis" };
    }
    async append(kind, payload) {
        const { seq, hash: prev } = await this.head();
        const ts = new Date().toISOString();
        const body = { kind, ...payload };
        const hash = createHash("sha256").update(prev + canonical(body) + ts).digest("hex");
        const entry = { seq: seq + 1, ts, prev, hash, ...body };
        const file = join(this.dir, `${ts.slice(0, 10)}.jsonl`);
        // Start on a fresh line after a torn one, so the new entry is not glued to it.
        const lead = (await tailOf(file)).torn ? "\n" : "";
        await appendFile(file, `${lead}${JSON.stringify(entry)}\n`);
        return entry;
    }
    /** Recompute the chain; returns the first broken seq or null when intact. */
    async verify() {
        await mkdir(this.dir, { recursive: true });
        const files = (await readdir(this.dir)).filter((f) => f.endsWith(".jsonl")).sort();
        let prev = "genesis";
        let n = 0;
        for (const f of files) {
            const text = await readFile(join(this.dir, f), "utf8");
            for (const line of text.split("\n")) {
                const e = line.trim() ? parseEntry(line) : null;
                if (!e)
                    continue;
                const { seq, ts, prev: p, hash, ...body } = e;
                const expect = createHash("sha256").update(prev + canonical(body) + ts).digest("hex");
                if (p !== prev || hash !== expect)
                    return { entries: n, broken: seq };
                prev = hash;
                n++;
            }
        }
        return { entries: n, broken: null };
    }
}
/** Every flag in the audit log under `home`, oldest first. A torn line is skipped. */
export async function auditFlags(home) {
    const dir = join(home, "audit");
    const files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".jsonl")).sort();
    const out = [];
    for (const f of files) {
        for (const line of (await readFile(join(dir, f), "utf8")).split("\n")) {
            const e = line.trim() ? parseEntry(line) : null;
            if (e?.kind === "flag")
                out.push(e);
        }
    }
    return out;
}
