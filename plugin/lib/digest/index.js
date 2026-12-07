/**
 * `watchful digest`: what a reviewer reads about how the user worked with Claude (ADR-0041 items 1, 4). One
 * session or the last week: each thing the user typed, with what Claude did for it (tool calls, failures, output
 * tokens, context size, time), how Claude closed the step, and the outcome facts of `signals.ts` (checks run and
 * failed, commits, plans, questions). No model call; the text is capped by `render.ts`.
 * Reads transcripts and the audit log. Writes nothing.
 */
import { readFile } from "node:fs/promises";
import { contextOf, resultToText } from "../model/session.js";
import { contentBlocks, discoverTranscripts, parseTranscript, } from "../transcript/index.js";
import { auditFlags } from "../audit/log.js";
import { sessionProject } from "../util/repo.js";
import { pushTo } from "../util/text.js";
import { DAY_MS } from "../util/time.js";
import { checkFailure, isCheck, isCommit, isPush } from "./signals.js";
import { newTrace, traceTool } from "./trace.js";
import { writesHandoff } from "../hook/handoff.js";
/**
 * A session whose context peaked this high counts as heavy. One bar for the week's totals, the weekly note,
 * and what a review counts.
 */
export const HEAVY_CONTEXT = 200_000;
const INTERRUPT = "[Request interrupted";
/** Records nobody typed that wake Claude up, by how their text starts. */
export const PEER_MESSAGE = "(a message from another session)";
const EVENTS = [
    [/^<task-notification/, "(a background task finished)"],
    [/^Another Claude session sent a message/, PEER_MESSAGE],
];
const UNPROMPTED = "(Claude worked with no new prompt)";
function newPrompt(kind, text, at) {
    return {
        kind,
        at,
        text,
        chars: text.length,
        calls: 0,
        failed: 0,
        tools: {},
        failedTools: {},
        modelCalls: 0,
        outputTokens: 0,
        contextStart: 0,
        contextEnd: 0,
        seconds: 0,
        idleSeconds: 0,
        interrupted: false,
        closing: "",
        checks: 0,
        checksFailed: 0,
        endedFailing: false,
        commits: 0,
        pushes: 0,
        plans: 0,
        questions: 0,
    };
}
const tag = (text, name) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim();
/** "/handoff pick up from x" for a slash command record; undefined for any other text. */
function commandOf(text) {
    const name = tag(text, "command-name")?.replace(/^\//, "");
    if (!name)
        return undefined;
    const args = tag(text, "command-args");
    return { name, line: args ? `/${name} ${args}` : `/${name}` };
}
/** What a user record says: its text blocks joined, with a marker for each image. */
function userText(rec) {
    const parts = [];
    for (const b of contentBlocks(rec)) {
        if (b.type === "text")
            parts.push(b.text);
        else if (b.type === "image")
            parts.push("[image]");
    }
    return parts.join("\n").trim();
}
const secondsBetween = (from, to) => from && to ? Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000)) : 0;
/** Folds a transcript's records into a session digest, one record at a time. */
class Builder {
    out;
    cur;
    /** Claude's last message so far, for time spent and time idle. */
    lastReply;
    outputById = new Map();
    callPrompt = new Map();
    /** The id of the last check run in each step, and in the session: its result decides how things ended. */
    lastCheckOf = new Map();
    lastCheck;
    models = new Set();
    /** Skills and slash commands seen so far, in order. */
    loaded = new Set();
    trace = newTrace();
    constructor(file) {
        this.out = {
            sessionId: file.sessionId,
            project: "",
            models: [],
            prompts: [],
            peakContext: 0,
            compactions: 0,
            skills: {},
            subagents: [],
            flags: [],
            lastCheck: "none",
            interactive: true,
            trace: this.trace,
            handoffs: [],
            compacts: [],
        };
    }
    add(rec) {
        if (rec.isSidechain)
            return;
        if (rec.entrypoint?.startsWith("sdk"))
            this.out.interactive = false;
        this.out.cwd ??= rec.cwd;
        if (rec.timestamp) {
            this.out.start ??= rec.timestamp;
            this.out.end = rec.timestamp;
        }
        if (rec.type === "assistant")
            this.assistant(rec);
        else if (rec.type === "user")
            this.user(rec);
        else if (rec.type === "system")
            this.system(rec);
    }
    finish() {
        this.out.models = [...this.models];
        return this.out;
    }
    start(kind, text, at) {
        const p = newPrompt(kind, text, at);
        p.idleSeconds = secondsBetween(this.lastReply, at);
        this.out.prompts.push(p);
        this.cur = p;
        return p;
    }
    /** The prompt that owns the work happening now. Work that follows no prompt, or a local command, is an event. */
    promptAt(at) {
        return !this.cur || this.cur.local ? this.start("event", UNPROMPTED, at) : this.cur;
    }
    assistant(rec) {
        const p = this.promptAt(rec.timestamp);
        const model = rec.message?.model;
        if (model && model !== "<synthetic>")
            this.models.add(model);
        this.usage(p, rec);
        if (rec.timestamp) {
            this.lastReply = rec.timestamp;
            p.seconds = secondsBetween(p.at, rec.timestamp);
        }
        for (const b of contentBlocks(rec)) {
            if (b.type === "text") {
                const text = b.text.trim();
                if (text)
                    p.closing = text;
            }
            else if (b.type === "tool_use") {
                this.toolUse(p, b, rec.timestamp);
            }
        }
    }
    toolUse(p, tu, at = "") {
        const input = (tu.input && typeof tu.input === "object" ? tu.input : {});
        const command = tu.name === "Bash" && typeof input.command === "string" ? input.command : "";
        const check = command !== "" && isCheck(command);
        p.calls++;
        p.tools[tu.name] = (p.tools[tu.name] ?? 0) + 1;
        this.callPrompt.set(tu.id, { prompt: p, name: tu.name, check });
        if (typeof input.skill === "string" && tu.name === "Skill")
            this.skill(input.skill);
        traceTool(this.trace, tu.name, input, at, this.loaded);
        if (at && writesHandoff(tu.name, input))
            this.out.handoffs.push(at);
        if (tu.name === "ExitPlanMode")
            p.plans++;
        if (tu.name === "AskUserQuestion")
            p.questions++;
        if (command && isCommit(command))
            p.commits++;
        if (command && isPush(command))
            p.pushes++;
        if (check)
            this.checkStarted(p, tu.id);
    }
    /** A check counts as passed until its result says otherwise. */
    checkStarted(p, id) {
        p.checks++;
        p.endedFailing = false;
        this.lastCheckOf.set(p, id);
        this.lastCheck = id;
        this.out.lastCheck = "passed";
    }
    checkEnded(p, id, failure) {
        if (failure) {
            p.checksFailed++;
            p.checkFailure ??= failure;
        }
        if (this.lastCheckOf.get(p) === id)
            p.endedFailing = failure !== undefined;
        if (this.lastCheck === id)
            this.out.lastCheck = failure ? "failed" : "passed";
    }
    /** One API message is stored as several records that repeat its usage: count each message once. */
    usage(p, rec) {
        const u = rec.message?.usage;
        const id = rec.message?.id;
        if (!u || !id)
            return;
        const before = this.outputById.get(id);
        const output = u.output_tokens ?? 0;
        const model = rec.message?.model;
        const use = model && model !== "<synthetic>"
            ? ((this.out.modelUse ??= {})[model] ??= { calls: 0, read: 0, written: 0 })
            : undefined;
        if (output > (before ?? 0)) {
            p.outputTokens += output - (before ?? 0);
            if (use)
                use.written += output - (before ?? 0);
            this.outputById.set(id, output);
        }
        if (before !== undefined)
            return;
        this.outputById.set(id, output);
        const context = contextOf(u);
        if (use) {
            use.calls++;
            use.read += context;
        }
        p.modelCalls++;
        if (!p.contextStart)
            p.contextStart = context;
        p.contextEnd = context;
        if (context > this.out.peakContext)
            this.out.peakContext = context;
    }
    user(rec) {
        const blocks = contentBlocks(rec);
        let sawResult = false;
        for (const b of blocks) {
            if (b.type !== "tool_result")
                continue;
            sawResult = true;
            const tr = b;
            const call = this.callPrompt.get(tr.tool_use_id);
            if (!call)
                continue;
            if (call.check) {
                this.checkEnded(call.prompt, tr.tool_use_id, checkFailure(resultToText(tr.content), Boolean(tr.is_error)));
            }
            if (!tr.is_error)
                continue;
            call.prompt.failed++;
            call.prompt.failedTools[call.name] = (call.prompt.failedTools[call.name] ?? 0) + 1;
        }
        if (sawResult || rec.isCompactSummary)
            return;
        const text = userText(rec);
        if (!text)
            return;
        const event = EVENTS.find(([re]) => re.test(text));
        if (event)
            this.start("event", event[1], rec.timestamp);
        else if (rec.isMeta)
            return;
        else if (text.startsWith(INTERRUPT)) {
            if (this.cur)
                this.cur.interrupted = true;
        }
        else if (text.startsWith("<local-command-stdout")) {
            if (this.cur?.kind === "command")
                this.cur.local = true;
        }
        else if (text.startsWith("<"))
            this.command(text, rec.timestamp);
        else
            this.start("typed", text, rec.timestamp);
    }
    system(rec) {
        if (rec.subtype === "compact_boundary") {
            const meta = rec.compactMetadata;
            this.out.compactions++;
            if (rec.timestamp)
                this.out.compacts.push({ at: rec.timestamp, typed: meta?.trigger === "manual" });
            this.promptAt(rec.timestamp).compactedAt = meta?.preTokens ?? this.out.peakContext;
        }
        else if (rec.subtype === "local_command" && typeof rec.content === "string") {
            this.command(rec.content, rec.timestamp, true);
        }
    }
    /** A slash command becomes a prompt. Other wrapped records (reminders, hook output) are not typed. */
    command(text, at, local) {
        const c = commandOf(text);
        if (!c)
            return;
        const p = this.start("command", c.line, at);
        this.loaded.add(c.name);
        if (at && writesHandoff("Skill", { skill: c.name }))
            this.out.handoffs.push(at);
        p.command = c.name;
        if (local)
            p.local = true;
    }
    skill(name) {
        this.loaded.add(name);
        this.out.skills[name] = (this.out.skills[name] ?? 0) + 1;
    }
}
/** A subagent's own transcript: what it cost, which the main transcript does not record. */
async function subagentDigest(file) {
    const out = { type: "agent", calls: 0, outputTokens: 0, peakContext: 0 };
    const outputById = new Map();
    for await (const rec of parseTranscript(file.path)) {
        if (rec.type !== "assistant")
            continue;
        out.calls += contentBlocks(rec).filter((b) => b.type === "tool_use").length;
        const id = rec.message?.id;
        const u = rec.message?.usage;
        if (!id || !u)
            continue;
        outputById.set(id, Math.max(outputById.get(id) ?? 0, u.output_tokens ?? 0));
        out.peakContext = Math.max(out.peakContext, contextOf(u));
    }
    for (const n of outputById.values())
        out.outputTokens += n;
    try {
        const raw = await readFile(file.path.replace(/\.jsonl$/, ".meta.json"), "utf8");
        const meta = JSON.parse(raw);
        if (meta.agentType)
            out.type = meta.agentType;
    }
    catch {
        /* older transcripts have no meta file */
    }
    return out;
}
/** The digest of one main transcript and its subagent transcripts. Flags are added by the caller. */
export async function digestFile(file, subagents = []) {
    const b = new Builder(file);
    for await (const rec of parseTranscript(file.path))
        b.add(rec);
    const d = b.finish();
    // An event that woke nothing up is noise. A slash command that reached the model loaded a skill.
    // A command with no model call is one Claude Code handled itself.
    d.prompts = d.prompts.filter((p) => p.kind !== "event" || p.modelCalls);
    for (const p of d.prompts) {
        if (p.kind !== "command")
            continue;
        if (!p.modelCalls)
            p.local = true;
        else if (!p.local)
            d.skills[p.command] = (d.skills[p.command] ?? 0) + 1;
    }
    d.project = sessionProject(d.cwd, file.projectSlug);
    for (const s of subagents)
        d.subagents.push(await subagentDigest(s));
    return d;
}
async function corpus(files) {
    const subagents = new Map();
    const mains = [];
    for (const f of files ?? (await discoverTranscripts())) {
        if (f.isSubagent)
            pushTo(subagents, f.sessionId, f);
        else
            mains.push(f);
    }
    return { mains, subagents };
}
async function flagsBySession(home) {
    const out = new Map();
    for (const f of await auditFlags(home))
        pushTo(out, f.sessionId, { tripwire: f.tripwire, summary: f.summary });
    return out;
}
/** One session by its id or the start of its id. Throws a readable error for no match or several. */
export async function digestSession(home, id, files) {
    const c = await corpus(files);
    const hits = c.mains.filter((f) => f.sessionId.startsWith(id));
    if (!hits.length)
        throw new Error(`No session starts with "${id}".`);
    if (hits.length > 1) {
        const ids = hits.slice(0, 5).map((f) => f.sessionId).join(", ");
        throw new Error(`${hits.length} sessions start with "${id}": ${ids}. Give more of the id.`);
    }
    const d = await digestFile(hits[0], c.subagents.get(hits[0].sessionId));
    d.flags = (await flagsBySession(home)).get(d.sessionId) ?? [];
    return d;
}
/** Every session active at or after `since` that the user typed in, outside Watchful's own folders. */
export async function digestWeek(home, since, files, opts = {}) {
    const t0 = Date.parse(since);
    const before = t0 - 7 * DAY_MS;
    const c = await corpus(files);
    const flags = await flagsBySession(home);
    const out = { since, sessions: [], leftOut: { notInteractive: 0, nothingTyped: 0 } };
    if (opts.previous)
        out.previous = [];
    for (const f of c.mains) {
        if (f.mtimeMs < (opts.previous ? before : t0))
            continue;
        const d = await digestFile(f, c.subagents.get(f.sessionId));
        if (!d.end || d.cwd?.startsWith(home))
            continue;
        if (Date.parse(d.end) < t0) {
            const typed = d.interactive && d.prompts.some((p) => p.kind !== "event" && p.modelCalls);
            if (out.previous && typed && Date.parse(d.end) >= before)
                out.previous.push(d);
            continue;
        }
        if (!d.interactive)
            out.leftOut.notInteractive++;
        else if (!d.prompts.some((p) => p.kind !== "event" && p.modelCalls))
            out.leftOut.nothingTyped++;
        else
            out.sessions.push({ ...d, flags: flags.get(d.sessionId) ?? [] });
    }
    out.sessions.sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""));
    return out;
}
