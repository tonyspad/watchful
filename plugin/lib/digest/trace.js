/**
 * What a review needs to tell whose work a commit held when sessions share a folder (ADR-0048): each commit
 * command Claude ran, the files the session named, the files it wrote, and the messages it sent other sessions.
 * Pure text rules over tool inputs, no model.
 */
import { basename } from "node:path";
import { isCommit } from "./signals.js";
export const newTrace = () => ({ commits: [], named: new Map(), wrote: new Map(), sent: 0 });
/** A subagent is addressed by its id; another session by its name or its socket. */
const SUBAGENT_ID = /^[0-9a-f]{12,}$/;
const PATH_KEYS = ["file_path", "path", "notebook_path"];
const WRITERS = new Set(["Edit", "Write", "NotebookEdit"]);
/** The words of a shell command that look like a path: they hold a slash or end in a file extension. */
function pathsIn(command) {
    return command.split(/[\s"'`=,;()<>|&]+/).filter((w) => w.includes("/") || /\.\w{1,6}$/.test(w));
}
function name(t, path, at) {
    const file = basename(path.replace(/\/+$/, ""));
    if (file && !t.named.has(file))
        t.named.set(file, at);
}
function wrote(t, path, at) {
    const seen = t.wrote.get(path);
    t.wrote.set(path, [seen?.[0] ?? at, at]);
}
/** Fold one tool call into the trace. `loaded` is the skills the session has loaded so far. */
export function traceTool(t, tool, input, at, loaded) {
    const command = tool === "Bash" && typeof input.command === "string" ? input.command : "";
    for (const w of pathsIn(command))
        name(t, w, at);
    if (command && isCommit(command))
        t.commits.push({ at, command, skills: [...loaded] });
    for (const k of PATH_KEYS) {
        const v = input[k];
        if (typeof v !== "string")
            continue;
        name(t, v, at);
        if (WRITERS.has(tool))
            wrote(t, v, at);
    }
    if (tool === "SendMessage" && typeof input.to === "string" && !SUBAGENT_ID.test(input.to))
        t.sent++;
}
