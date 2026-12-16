/**
 * Builds a session model (turns, tool calls, text) from raw transcript records.
 * Pure data; the hook and the routine detector read this, never the raw file.
 */
import { contentBlocks, parseTranscript, } from "../transcript/index.js";
const CONNECTOR_TOOL = /^mcp__claude_ai_(.+?)__/;
const CONNECTOR_SERVER = /^claude\.ai (.+)$/;
/**
 * The claude.ai connector a tool or server name belongs to, as the user knows it ("Google Drive"); undefined for
 * any other name. Tool names spell it `mcp__claude_ai_Google_Drive__<tool>`, server names `claude.ai Google Drive`.
 */
export function connectorName(name) {
    const tool = CONNECTOR_TOOL.exec(name);
    if (tool)
        return tool[1].replace(/_/g, " ");
    return CONNECTOR_SERVER.exec(name)?.[1];
}
/** Add the connectors an attachment record says loaded (ADR-0061 item 1). */
function addConnectors(session, rec) {
    const a = rec.attachment;
    if (a?.type !== "deferred_tools_delta" && a?.type !== "mcp_instructions_delta")
        return;
    for (const n of a.addedNames ?? []) {
        const c = typeof n === "string" ? connectorName(n) : undefined;
        if (c && !session.connectors.includes(c))
            session.connectors.push(c);
    }
}
export function salientInput(name, input) {
    const pick = (k) => (typeof input[k] === "string" ? input[k] : undefined);
    switch (name) {
        case "Bash":
            return pick("command") ?? JSON.stringify(input);
        case "Read":
        case "Write":
        case "NotebookEdit":
            return pick("file_path") ?? JSON.stringify(input);
        case "Edit":
            return `${pick("file_path") ?? ""}#${(pick("old_string") ?? "").slice(0, 80)}`;
        case "Grep":
            return `${pick("pattern") ?? ""} ${pick("path") ?? ""}`.trim();
        case "Glob":
            return `${pick("pattern") ?? ""} ${pick("path") ?? ""}`.trim();
        case "WebFetch":
            return pick("url") ?? JSON.stringify(input);
        case "WebSearch":
            return pick("query") ?? JSON.stringify(input);
        default:
            return JSON.stringify(input).slice(0, 300);
    }
}
/** A tool result as text: a string as is, or its text blocks joined. */
export function resultToText(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        return content
            .map((c) => c && typeof c === "object" && "text" in c && typeof c.text === "string"
            ? c.text
            : "")
            .join("\n");
    }
    return "";
}
/** One tool_use block as a call, added to the session and to its turn. */
function addCall(b, turn, tu) {
    const input = (tu.input && typeof tu.input === "object" ? tu.input : {});
    const call = {
        id: tu.id,
        index: b.session.toolCalls.length,
        turnIndex: turn.index,
        timestamp: turn.timestamp,
        name: tu.name,
        input,
        key: toolKey(tu.name, input),
        isError: false,
        resultText: "",
        resultBytes: 0,
    };
    b.session.toolCalls.push(call);
    b.callById.set(call.id, call);
    turn.toolCallIds.push(call.id);
}
/** An assistant record as one turn: its text, thinking and tool calls. */
function addTurn(b, rec) {
    // Split records of one API message repeat its usage: attribute it to the first record only.
    const msgId = rec.message?.id;
    const repeat = msgId !== undefined && b.seenMessages.has(msgId);
    if (msgId !== undefined)
        b.seenMessages.add(msgId);
    const turn = {
        index: b.session.turns.length,
        timestamp: rec.timestamp,
        model: rec.message?.model,
        usage: repeat ? undefined : rec.message?.usage,
        texts: [],
        thinking: [],
        toolCallIds: [],
    };
    for (const blk of contentBlocks(rec)) {
        if (blk.type === "text")
            turn.texts.push(blk.text);
        else if (blk.type === "thinking") {
            const t = blk.thinking;
            if (t)
                turn.thinking.push(t);
        }
        else if (blk.type === "tool_use")
            addCall(b, turn, blk);
    }
    b.session.turns.push(turn);
}
/** A user record: a typed prompt, or the results of earlier tool calls. */
function addUser(b, rec) {
    const { session } = b;
    const blocks = contentBlocks(rec);
    if (!blocks.some((blk) => blk.type === "tool_result")) {
        const text = blocks
            .filter((blk) => blk.type === "text")
            .map((blk) => blk.text)
            .join("\n")
            .trim();
        if (text && !text.startsWith("<") && !text.startsWith("[Request interrupted")) {
            if (!session.firstPrompt)
                session.firstPrompt = text.slice(0, 500);
            session.prompts.push({ turnIndex: session.turns.length, timestamp: rec.timestamp, text: text.slice(0, 500) });
        }
    }
    for (const blk of blocks) {
        if (blk.type !== "tool_result")
            continue;
        const tr = blk;
        const call = b.callById.get(tr.tool_use_id);
        if (!call)
            continue;
        call.isError = Boolean(tr.is_error);
        call.resultText = resultToText(tr.content);
        call.resultBytes = Buffer.byteLength(call.resultText, "utf8");
        if (rec.toolUseResult)
            call.toolUseResult = rec.toolUseResult;
    }
}
export async function buildSession(file) {
    const session = { file, firstPrompt: "", prompts: [], turns: [], toolCalls: [], connectors: [] };
    const b = { session, callById: new Map(), seenMessages: new Set() };
    for await (const rec of parseTranscript(file.path)) {
        if (rec.cwd && !session.cwd)
            session.cwd = rec.cwd;
        if (rec.timestamp) {
            if (!session.firstTimestamp || rec.timestamp < session.firstTimestamp)
                session.firstTimestamp = rec.timestamp;
            if (!session.lastTimestamp || rec.timestamp > session.lastTimestamp)
                session.lastTimestamp = rec.timestamp;
        }
        if (rec.type === "assistant")
            addTurn(b, rec);
        else if (rec.type === "user")
            addUser(b, rec);
        else if (rec.type === "attachment")
            addConnectors(session, rec);
    }
    return session;
}
export function outputTokens(t) {
    return t.usage?.output_tokens ?? 0;
}
export const contextTokens = (t) => contextOf(t.usage);
const byTurn = new WeakMap();
/** The session's tool calls made in turn `t`. Indexed once per session; detectors ask for every turn. */
export function callsInTurn(s, t) {
    let index = byTurn.get(s);
    if (!index) {
        index = [];
        for (const c of s.toolCalls)
            (index[c.turnIndex] ??= []).push(c);
        byTurn.set(s, index);
    }
    return index[t] ?? [];
}
/** Tokens the model read this call: uncached input plus cache writes plus cache reads. */
export const contextOf = (u) => u ? (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) : 0;
/** Two calls with the same key are the same step repeated: tool name plus its salient input. */
export const toolKey = (name, input) => `${name}\u0000${salientInput(name, input)}`;
