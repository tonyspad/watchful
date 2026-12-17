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

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data?: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; is_error?: boolean; content?: unknown }
  | { type: string; [k: string]: unknown };

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens_details?: { thinking_tokens?: number };
}

export interface TranscriptRecord {
  type: string;
  uuid?: string;
  parentUuid?: string | null;
  sessionId?: string;
  timestamp?: string;
  cwd?: string;
  gitBranch?: string;
  version?: string;
  entrypoint?: string;
  isSidechain?: boolean;
  agentId?: string;
  message?: {
    /** API message id. One message can be stored as several records (one per content block), each repeating
     * the same usage; count usage once per id. */
    id?: string;
    role?: string;
    model?: string;
    content?: ContentBlock[] | string;
    stop_reason?: string;
    usage?: Usage;
  };
  toolUseResult?: Record<string, unknown>;
  /**
   * What Claude Code added to the session without a turn. Two kinds name the MCP servers that loaded:
   * `deferred_tools_delta` (tool names, `mcp__<server>__<tool>`) and `mcp_instructions_delta` (server names).
   */
  attachment?: { type?: string; addedNames?: unknown[]; [k: string]: unknown };
  /**
   * On an `api-request` record (newer Claude Code versions): what the call was sent with. `querySource` says
   * which thread sent it; `repl_main_thread` is the session itself.
   */
  querySource?: string;
  params?: { model?: string; output_config?: { effort?: string }; [k: string]: unknown };
  [k: string]: unknown;
}

export interface TranscriptFile {
  path: string;
  projectSlug: string;
  sessionId: string;
  isSubagent: boolean;
  mtimeMs: number;
}

export function claudeProjectsDir(): string {
  return process.env.WATCHFUL_CLAUDE_PROJECTS ?? join(homedir(), ".claude", "projects");
}

/** The transcript of one session, by its full id, in whichever project folder holds it. */
export async function sessionFile(projectsDir: string, sessionId: string): Promise<string | undefined> {
  for (const d of await readdir(projectsDir).catch(() => [] as string[])) {
    const p = join(projectsDir, d, `${sessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** Sessions run from temp dirs: Watchful's own eval sandboxes and replays, and other throwaway runs. */
function isTempSlug(slug: string): boolean {
  return /^-(private-)?(var-folders|tmp)-/.test(slug) || /watchful-(eval|run)-/.test(slug);
}

interface DiscoverOptions {
  /** Include sessions whose cwd was a temp dir (excluded by default so evals never pollute scans). */
  includeTemp?: boolean;
}

/** Find every main and subagent transcript under the Claude projects dir. */
export async function discoverTranscripts(
  root = claudeProjectsDir(),
  opts: DiscoverOptions = {},
): Promise<TranscriptFile[]> {
  const out: TranscriptFile[] = [];
  let projects: string[];
  try {
    projects = await readdir(root);
  } catch {
    return out;
  }
  for (const slug of projects) {
    if (!opts.includeTemp && isTempSlug(slug)) continue;
    const projDir = join(root, slug);
    let entries: string[];
    try {
      entries = await readdir(projDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(projDir, entry);
      if (entry.endsWith(".jsonl")) {
        // Claude Code may delete a transcript between readdir and stat.
        const s = await stat(full).catch(() => null);
        if (!s) continue;
        out.push({
          path: full,
          projectSlug: slug,
          sessionId: entry.replace(/\.jsonl$/, ""),
          isSubagent: false,
          mtimeMs: s.mtimeMs,
        });
        continue;
      }
      const subDir = join(full, "subagents");
      let subs: string[] = [];
      try {
        subs = await readdir(subDir);
      } catch {
        continue;
      }
      for (const sub of subs) {
        if (!sub.endsWith(".jsonl")) continue;
        const subPath = join(subDir, sub);
        const s = await stat(subPath).catch(() => null);
        if (!s) continue;
        out.push({
          path: subPath,
          projectSlug: slug,
          sessionId: entry,
          isSubagent: true,
          mtimeMs: s.mtimeMs,
        });
      }
    }
  }
  return out;
}

/** One transcript line as a record; null for a blank line, a torn line, or JSON that is not a record. */
export function parseRecord(line: string, onBadLine?: ParseOptions["onBadLine"]): TranscriptRecord | null {
  if (!line.trim()) return null;
  try {
    const rec = JSON.parse(line) as TranscriptRecord;
    return rec && typeof rec === "object" && typeof rec.type === "string" ? rec : null;
  } catch (err) {
    onBadLine?.(line, err);
    return null;
  }
}

interface ParseOptions {
  /** Byte offset to start from; used by the live tailer to skip history. */
  fromByte?: number;
  /** Called for lines that fail to parse (truncated tail, corruption). */
  onBadLine?: (line: string, err: unknown) => void;
}

/** Stream records from a transcript file. Read-only. */
export async function* parseTranscript(
  path: string,
  opts: ParseOptions = {},
): AsyncGenerator<TranscriptRecord> {
  const stream = createReadStream(path, { start: opts.fromByte ?? 0, encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    const rec = parseRecord(line, opts.onBadLine);
    if (rec) yield rec;
  }
}

/** Normalize message content to an array of blocks (some records carry a plain string). */
export function contentBlocks(rec: TranscriptRecord): ContentBlock[] {
  const c = rec.message?.content;
  if (Array.isArray(c)) return c;
  if (typeof c === "string") return [{ type: "text", text: c }];
  return [];
}
