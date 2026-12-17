/**
 * Per-session incremental state for the live hook. Small JSON under ~/.watchful/state/.
 * Updated from the transcript tail on every hook call, so each call is O(new records).
 *
 * The file holds counts, never content: a repeated tool call is remembered by a hash of its input
 * (`stateKey`), so no shell command or file path is written here, and at most `MAX_CALLS` are kept.
 */
import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { contentBlocks, parseRecord, type TranscriptRecord } from "../transcript/index.js";
import { writeAtomic } from "../util/fs.js";
import { contextOf, toolKey } from "../model/session.js";
import { CHEAPER, isTopTier, usd } from "../model/pricing.js";
import { EDIT_TOOLS, HEAVY_TOOLS, PLAN_TOOLS, PROSE_FILE } from "./thresholds.js";

interface CallStat { n: number; errors: number }

/** How many distinct tool calls a session's state remembers. The least recently made is dropped first. */
export const MAX_CALLS = 500;

/**
 * A tool call's key in the saved state: the tool's name and a short hash of its input. Two calls with the same
 * key are the same step repeated (`toolKey`), and the input itself stays out of the file.
 */
export const stateKey = (name: string, input: Record<string, unknown>): string =>
  `${name}:${createHash("sha256").update(toolKey(name, input)).digest("hex").slice(0, 16)}`;

/** The count for `key`, made the most recent one; the oldest is dropped past `MAX_CALLS`. */
function touch(calls: Record<string, CallStat>, key: string): CallStat {
  const c = calls[key] ?? { n: 0, errors: 0 };
  delete calls[key];
  calls[key] = c;
  const keys = Object.keys(calls);
  if (keys.length > MAX_CALLS) delete calls[keys[0]];
  return c;
}

/** One request and the work it caused, as the model-fit note counts it. */
export interface Job {
  /** Assistant records so far: 0 means no reply yet. */
  turns: number;
  /** Tool calls that failed. */
  errors: number;
  /** A shell, subagent, workflow or notebook call, or a write to a file that is not prose. */
  heavy?: boolean;
  /** Typed in plan mode, or it entered or left plan mode. */
  plan?: boolean;
}

/** The session's requests, for the model-fit note (ADR-0064 item 1). */
export interface FitState {
  /** Requests finished: a later request was typed after them. */
  jobs: number;
  /** How many finished requests were chat or document work. Absent in a state file written before 0.3.1. */
  light?: number;
  /** Whether every call ran on a top model, up to the note's showing. */
  top: boolean;
  /** What the requests cost at API prices, and what they would cost on `CHEAPER`, up to the note's showing. */
  cost: number;
  cheaper: number;
  /** The request under way. */
  cur?: Job;
}

export interface SessionState {
  sessionId: string;
  transcriptPath: string;
  offset: number;
  turns: number;
  model?: string;
  lastCacheRead: number;
  /** Full context of the latest call: input plus cache reads and writes. */
  lastContext?: number;
  maxContext: number;
  sumCacheRead: number;
  calls: Record<string, CallStat>;
  nudges: { key: string; ts: string; tripwire: string }[];
  notifiedCarry: boolean;
  /** Tool results over the size threshold this session; counted, never flagged one by one (ADR-0041). */
  oversized?: number;
  /** Model calls, one per assistant message id (a message spans several records). */
  apiCalls?: number;
  lastMessageId?: string;
  /** Set once contextAt10 went into the baseline. */
  baselineSampled?: boolean;
  /** Requests the user typed, for calls per request. */
  userMessages?: number;
  /** Context at the 10th call, this session's contribution to the fresh-session baseline. */
  contextAt10?: number;
  /** Tool calls still waiting for their result, by tool_use id, so a result read in a later call finds its key. */
  pending?: Record<string, string>;
  /** Last in-session handoff recommendation, so it backs off. Cleared when the session compacts. */
  handoffNudge?: { ts: string; context: number };
  /** A parked offer whose moment this session just saw; shown at the next prompt (ADR-0042 item 2). */
  offerDue?: string;
  fit?: FitState;
  /** The effort the session's latest call was sent with; absent on transcripts that do not record it. */
  effort?: string;
  /** Set when the model-fit note was shown; `followed` once a later call ran on a cheaper model. */
  modelNudge?: { ts: string; followed?: boolean; recorded?: boolean };
  updatedAt: string;
}

function stateDir(home: string): string {
  return join(home, "state");
}

export async function loadState(home: string, sessionId: string, transcriptPath: string): Promise<SessionState> {
  const p = join(stateDir(home), `${sessionId}.json`);
  try {
    const s = JSON.parse(await readFile(p, "utf8")) as SessionState;
    if (s.transcriptPath === transcriptPath) return withoutContent(s);
  } catch {
    /* fresh */
  }
  return {
    sessionId,
    transcriptPath,
    offset: 0,
    turns: 0,
    lastCacheRead: 0,
    maxContext: 0,
    sumCacheRead: 0,
    calls: {},
    nudges: [],
    notifiedCarry: false,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * A state file written before version 0.3.0 keyed its counts by the tool input itself. Those counts are dropped
 * on the first load, so the input is gone at the next save; the session's totals are kept.
 */
function withoutContent(s: SessionState): SessionState {
  if (!Object.keys(s.calls).some((k) => k.includes("\u0000"))) return s;
  return { ...s, calls: {}, pending: {}, nudges: s.nudges.map((n) => ({ ...n, key: "" })) };
}

export async function saveState(home: string, s: SessionState): Promise<void> {
  s.updatedAt = new Date().toISOString();
  await writeAtomic(join(stateDir(home), `${s.sessionId}.json`), JSON.stringify(s));
}

/** Bytes read per step, so a first call on a long transcript stays bounded in memory. */
const CHUNK = 8 * 1024 * 1024;

/** Pending tool ids kept at most; a result normally follows its call within a few records. */
const MAX_PENDING = 200;

/**
 * Read complete records appended since the last offset and fold them into the state. A last line without its
 * newline is still being written, so the offset stops before it and the next call reads it whole.
 */
export async function advance(s: SessionState): Promise<number> {
  let fh;
  try {
    fh = await open(s.transcriptPath, "r");
  } catch {
    return 0;
  }
  let consumed = 0;
  try {
    const size = (await fh.stat()).size;
    let pos = s.offset;
    let carry = Buffer.alloc(0);
    while (pos < size) {
      const chunk = Buffer.alloc(Math.min(CHUNK, size - pos));
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      const end = buf.lastIndexOf(0x0a);
      if (end < 0) {
        carry = buf;
        continue;
      }
      consumed += foldLines(s, buf.subarray(0, end).toString("utf8"));
      carry = buf.subarray(end + 1);
      s.offset = pos - carry.length;
    }
  } finally {
    await fh.close();
  }
  return consumed;
}

function foldLines(s: SessionState, text: string): number {
  let n = 0;
  for (const line of text.split("\n")) {
    const rec = parseRecord(line);
    if (!rec) continue;
    n++;
    fold(s, rec);
  }
  return n;
}

/** A user record that is a typed request, on any thread. */
export const isRequest = (rec: TranscriptRecord, blocks = contentBlocks(rec)): boolean =>
  rec.type === "user" && !blocks.some((b) => b.type === "tool_result") && Boolean(rec.timestamp) && typedByUser(rec, blocks);

/** A request the user typed: not meta, and not a wrapped record such as <bash-input> or <command-name>. */
function typedByUser(rec: TranscriptRecord, blocks: ReturnType<typeof contentBlocks>): boolean {
  if ((rec as { isMeta?: boolean }).isMeta) return false;
  const text = blocks.find((b) => b.type === "text") as { text?: string } | undefined;
  return Boolean(text?.text?.trim()) && !text!.text!.trimStart().startsWith("<");
}

/**
 * Chat or document work: no heavy call, no failed call, and not planning (ADR-0064 items 2 and 3). The rule
 * reads what the request did, never its wording.
 */
export const isLight = (j: Job): boolean => !j.heavy && !j.plan && j.errors === 0;

/** Whether one tool call makes its request heavy: see `HEAVY_TOOLS`, and a write to a file that is not prose. */
const isHeavyCall = (name: string, input: Record<string, unknown>): boolean =>
  HEAVY_TOOLS.has(name) || (EDIT_TOOLS.has(name) && !PROSE_FILE.test(String(input.file_path ?? "")));

const newJob = (): Job => ({ errors: 0, turns: 0 });
const newFit = (): FitState => ({ jobs: 0, light: 0, top: true, cost: 0, cheaper: 0 });

/** The request under way on the main thread. */
function fitJob(s: SessionState, rec: TranscriptRecord): Job | undefined {
  if (rec.isSidechain) return undefined;
  const fit = (s.fit ??= newFit());
  return (fit.cur ??= newJob());
}

/** One assistant record's share of the request under way: its model, and its usage counted once per message. */
function fitTurn(s: SessionState, rec: TranscriptRecord, firstOfMessage: boolean): void {
  const model = rec.message?.model;
  const real = model !== undefined && model !== "<synthetic>";
  if (real && s.modelNudge && !isTopTier(model)) s.modelNudge.followed = true;
  const job = fitJob(s, rec);
  if (!job) return;
  job.turns++;
  // The model and the cost are judged up to the note's showing; later requests are just counted.
  if (s.modelNudge) return;
  if (real && !isTopTier(model)) s.fit!.top = false;
  const u = rec.message?.usage;
  if (!u || !firstOfMessage) return;
  const tokens = {
    input: u.input_tokens,
    output: u.output_tokens,
    cacheWrite: u.cache_creation_input_tokens,
    cacheRead: u.cache_read_input_tokens,
  };
  s.fit!.cost += usd(tokens, model);
  s.fit!.cheaper += usd(tokens, CHEAPER.id);
}

/** A typed request closes the one before it. A request with no reply yet (typed twice, interrupted) is not one. */
function fitNextJob(s: SessionState): void {
  const fit = (s.fit ??= newFit());
  if (!fit.cur || fit.cur.turns === 0) return;
  if (isLight(fit.cur)) fit.light = (fit.light ?? 0) + 1;
  fit.jobs++;
  fit.cur = newJob();
}

/** Fold one transcript record into the state. Exported so a replay can run the live rule over a past transcript. */
export function fold(s: SessionState, rec: TranscriptRecord): void {
  const pending = (s.pending ??= {});
  if (rec.type === "api-request") {
    const effort = rec.params?.output_config?.effort;
    if (effort && (rec.querySource === undefined || rec.querySource.startsWith("repl_main"))) s.effort = effort;
  } else if (rec.type === "assistant") {
    s.turns++;
    if (rec.message?.model) s.model = rec.message.model;
    fitTurn(s, rec, rec.message?.id === undefined || rec.message.id !== s.lastMessageId);
    const u = rec.message?.usage;
    if (u) {
      const ctx = contextOf(u);
      s.lastCacheRead = u.cache_read_input_tokens ?? 0;
      s.lastContext = ctx;
      const id = rec.message?.id;
      // One message is split into several records that repeat its usage: count it once.
      if (id !== s.lastMessageId) {
        s.lastMessageId = id;
        s.apiCalls = (s.apiCalls ?? 0) + 1;
        if (s.apiCalls === 10) s.contextAt10 = ctx;
        s.sumCacheRead += u.cache_read_input_tokens ?? 0;
      }
      if (ctx > s.maxContext) s.maxContext = ctx;
    }
    for (const b of contentBlocks(rec)) {
      if (b.type !== "tool_use") continue;
      const tu = b as { id: string; name: string; input: unknown };
      const input = (tu.input && typeof tu.input === "object" ? tu.input : {}) as Record<string, unknown>;
      const key = stateKey(tu.name, input);
      const job = fitJob(s, rec);
      if (job && isHeavyCall(tu.name, input)) job.heavy = true;
      if (job && PLAN_TOOLS.has(tu.name)) job.plan = true;
      pending[tu.id] = key;
      const ids = Object.keys(pending);
      if (ids.length > MAX_PENDING) delete pending[ids[0]];
      touch(s.calls, key).n++;
    }
  } else if (rec.type === "user") {
    const blocks = contentBlocks(rec);
    let sawResult = false;
    for (const b of blocks) {
      if (b.type !== "tool_result") continue;
      sawResult = true;
      const tr = b as { tool_use_id: string; is_error?: boolean };
      const job = tr.is_error ? fitJob(s, rec) : undefined;
      if (job) job.errors++;
      const key = pending[tr.tool_use_id];
      if (!key) continue;
      delete pending[tr.tool_use_id];
      if (tr.is_error) touch(s.calls, key).errors++;
    }
    if (!sawResult && isRequest(rec, blocks)) {
      s.userMessages = (s.userMessages ?? 0) + 1;
      if (!rec.isSidechain) {
        fitNextJob(s);
        // Planning is not chat, however little it runs (ADR-0064 item 3). Older transcripts carry no mode.
        if (rec.permissionMode === "plan") fitJob(s, rec)!.plan = true;
      }
    }
  } else if (rec.type === "system" && rec.subtype === "compact_boundary") {
    // The context just fell, so the next note is due at the ratio again, not at 1.5 times the old size.
    s.handoffNudge = undefined;
  }
}
