/**
 * Read-only parser for Claude Code transcript JSONL files.
 * Never writes to ~/.claude. Streams line by line so 75 MB files are fine.
 * Schema notes: docs/research/02-tap-points.md and _raw/01-local-inspection.md.
 */
import { createReadStream, existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
export function claudeProjectsDir() {
    return process.env.WATCHFUL_CLAUDE_PROJECTS ?? join(homedir(), ".claude", "projects");
}
/** The transcript of one session, by its full id, in whichever project folder holds it. */
export async function sessionFile(projectsDir, sessionId) {
    for (const d of await readdir(projectsDir).catch(() => [])) {
        const p = join(projectsDir, d, `${sessionId}.jsonl`);
        if (existsSync(p))
            return p;
    }
    return undefined;
}
/** Sessions run from temp dirs: Watchful's own eval sandboxes and replays, and other throwaway runs. */
function isTempSlug(slug) {
    return /^-(private-)?(var-folders|tmp)-/.test(slug) || /watchful-(eval|run)-/.test(slug);
}
/** Find every main and subagent transcript under the Claude projects dir. */
export async function discoverTranscripts(root = claudeProjectsDir(), opts = {}) {
    const out = [];
    let projects;
    try {
        projects = await readdir(root);
    }
    catch {
        return out;
    }
    for (const slug of projects) {
        if (!opts.includeTemp && isTempSlug(slug))
            continue;
        const projDir = join(root, slug);
        let entries;
        try {
            entries = await readdir(projDir);
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            const full = join(projDir, entry);
            if (entry.endsWith(".jsonl")) {
                // Claude Code may delete a transcript between readdir and stat.
                const s = await stat(full).catch(() => null);
                if (!s)
                    continue;
                out.push({
                    path: full,
                    projectSlug: slug,
                    sessionId: entry.replace(/\.jsonl$/, ""),
                    isSubagent: false,
                    sizeBytes: s.size,
                    mtimeMs: s.mtimeMs,
                });
                continue;
            }
            const subDir = join(full, "subagents");
            let subs = [];
            try {
                subs = await readdir(subDir);
            }
            catch {
                continue;
            }
            for (const sub of subs) {
                if (!sub.endsWith(".jsonl"))
                    continue;
                const subPath = join(subDir, sub);
                const s = await stat(subPath).catch(() => null);
                if (!s)
                    continue;
                out.push({
                    path: subPath,
                    projectSlug: slug,
                    sessionId: entry,
                    isSubagent: true,
                    sizeBytes: s.size,
                    mtimeMs: s.mtimeMs,
                });
            }
        }
    }
    return out;
}
/** One transcript line as a record; null for a blank line, a torn line, or JSON that is not a record. */
export function parseRecord(line, onBadLine) {
    if (!line.trim())
        return null;
    try {
        const rec = JSON.parse(line);
        return rec && typeof rec === "object" && typeof rec.type === "string" ? rec : null;
    }
    catch (err) {
        onBadLine?.(line, err);
        return null;
    }
}
/** Stream records from a transcript file. Read-only. */
export async function* parseTranscript(path, opts = {}) {
    const stream = createReadStream(path, { start: opts.fromByte ?? 0, encoding: "utf8" });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
        const rec = parseRecord(line, opts.onBadLine);
        if (rec)
            yield rec;
    }
}
/** Normalize message content to an array of blocks (some records carry a plain string). */
export function contentBlocks(rec) {
    const c = rec.message?.content;
    if (Array.isArray(c))
        return c;
    if (typeof c === "string")
        return [{ type: "text", text: c }];
    return [];
}
