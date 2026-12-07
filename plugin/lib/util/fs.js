/** File IO every store shares: atomic writes, and reads that skip a torn line or a corrupt file. */
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
/** Write through a temp file and rename, so a reader never sees half a file. */
export async function writeAtomic(file, text, opts = {}) {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.watchful-${process.pid}`;
    await writeFile(tmp, text, opts);
    await rename(tmp, file);
}
/** Parsed JSON, or `fallback` when the file is missing or does not parse. */
export async function readJsonOr(file, fallback) {
    try {
        return JSON.parse(await readFile(file, "utf8"));
    }
    catch {
        return fallback;
    }
}
/** One parsed value per line. Blank lines and lines that do not parse (a torn append) are skipped. */
export function parseJsonl(text) {
    const out = [];
    for (const line of text.split("\n")) {
        if (!line.trim())
            continue;
        try {
            out.push(JSON.parse(line));
        }
        catch {
            /* torn line */
        }
    }
    return out;
}
/** `parseJsonl` of a file; a missing file is empty. */
export async function readJsonl(file) {
    return parseJsonl(await readFile(file, "utf8").catch(() => ""));
}
/** Every `*.json` in `dir`, sorted by name. A missing dir is empty; a file that does not parse is skipped. */
export async function readDirJson(dir) {
    const names = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".json")).sort();
    const all = await Promise.all(names.map((f) => readJsonOr(join(dir, f), undefined)));
    return all.filter((v) => v !== undefined);
}
