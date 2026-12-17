/**
 * The file-map fix for "Claude guesses file names" (ADR-0026). Each miss is sorted by cause from its error line,
 * and only two causes become text: a file that lives somewhere else in the project, and a command this Mac does
 * not have. Every other miss is left out and counted, so the review can say what the draft is built from.
 * Pure: takes error lines, paths, and the project's file list; returns lines and file text.
 */
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { escapeRegExp } from "../util/text.js";

/** An error line that says a file or a command was not found. */
export const MISSING_RE = /ENOENT|No such file or directory|does not exist|command not found|cannot find the path/i;
/** Errors that say "does not exist" about something other than a file, and grep output that quotes the phrase. */
const NOT_A_FILE_RE = /does not exist on type|error TS\d+|^[\w./-]+\.\w+:\d+:/;

/** The first line of a tool result that says a file or command is missing, or undefined. */
export function errorLine(text: string): string | undefined {
  for (const line of text.slice(0, 4000).split("\n")) {
    if (MISSING_RE.test(line) && !NOT_A_FILE_RE.test(line)) return line.trim().slice(0, 300);
  }
  return undefined;
}

const PATH_RES = [
  /No such file or directory[:,]?\s*(?:open |lstat |stat |scandir )?'([^']+)'/i,
  /could not open directory '([^']+)'/i,
  /Could not open file (\S+?):/i,
  /no such file or directory: (\S+)/i,
  /^(?:[\w.-]+: )+(?:warning: )?(?:open: )?([^\s:'][^:']*?): (?:open: )?No such file or directory/i,
];

/** The path an error line names as missing. */
export function missedPath(line: string): string | undefined {
  for (const re of PATH_RES) {
    const p = re.exec(line)?.[1]?.replace(/\/+$/, "");
    if (p && !p.startsWith("-")) return p;
  }
  return undefined;
}

export type SkipWhy = "temporary" | "outside" | "check" | "nowhere" | "not-a-file" | "unreadable";

export type Miss =
  | { kind: "folder"; real: string; startedIn?: string }
  | { kind: "tool"; name: string }
  | { kind: "skip"; why: SkipWhy };

export interface MissInput {
  /** The tool result's text; undefined when Watchful could not read it back. */
  result?: string;
  command: string;
  cwd: string;
  /** The project's top folder; undefined outside a project. */
  root?: string;
  /** Project files relative to root, as `git ls-files` lists them. */
  files: string[];
  exists: (abs: string) => boolean;
}

const TEMP_RE = /^\/(private\/)?(tmp|var\/folders)\//;

/** Whether a missed path is in a temporary folder, where a file map cannot help. */
export const isTemporary = (path: string): boolean => TEMP_RE.test(path);

/** `which X` and friends ask whether a command exists; a "not found" there is an answer, not a guess. */
const isProbe = (command: string, tool: string): boolean =>
  // The name is escaped (`g++` is a tool) and matched as a whole word.
  new RegExp(`(^|[;&|]\\s*)(which|command -v|type)\\s[^;&|]*(?<!\\w)${escapeRegExp(tool)}(?!\\w)`).test(command);

/** The tracked file, or folder, whose path ends with the most of `missed`; undefined when none does. */
function bestMatch(missed: string, files: string[]): string | undefined {
  const parts = missed.split("/");
  for (let n = parts.length; n >= 1; n--) {
    const tail = parts.slice(-n).join("/");
    const file = files.find((f) => f === tail || f.endsWith(`/${tail}`));
    if (file) return file;
    const inside = files.find((f) => f.startsWith(`${tail}/`) || f.includes(`/${tail}/`));
    if (inside) {
      return inside.startsWith(`${tail}/`) ? tail : inside.slice(0, inside.indexOf(`/${tail}/`) + tail.length + 1);
    }
  }
  return undefined;
}

function classifyPath(p: string, m: MissInput): Miss {
  const abs = isAbsolute(p) ? p : join(m.cwd, p);
  if (!m.root || !abs.startsWith(`${m.root}/`)) {
    return { kind: "skip", why: TEMP_RE.test(abs) ? "temporary" : "outside" };
  }
  if (m.exists(abs)) return { kind: "skip", why: "check" };
  const here = relative(m.root, m.cwd);
  // A path written from the project's top folder, used in a session that started in a subfolder.
  if (here && !isAbsolute(p) && m.exists(join(m.root, p))) return { kind: "folder", real: p, startedIn: here };
  const real = bestMatch(relative(m.root, abs), m.files);
  if (!real) return { kind: "skip", why: "nowhere" };
  // "tools/tools/x": the subfolder's own path written again from inside it.
  const doubled = here && !isAbsolute(p) && (p === here || p.startsWith(`${here}/`));
  return doubled ? { kind: "folder", real, startedIn: here } : { kind: "folder", real };
}

export function classify(m: MissInput): Miss {
  if (m.result === undefined) return { kind: "skip", why: "unreadable" };
  const line = errorLine(m.result);
  if (!line) return { kind: "skip", why: "not-a-file" };
  const tool = /command not found: (\S+)/.exec(line)?.[1] ?? /(\S+): command not found/.exec(line)?.[1];
  if (tool) return isProbe(m.command, tool) ? { kind: "skip", why: "check" } : { kind: "tool", name: tool };
  const p = missedPath(line);
  return p ? classifyPath(p, m) : { kind: "skip", why: "not-a-file" };
}

/** "scripts/x/.venv/bin/python" -> ["scripts/x", ".venv/"]: hidden folders and installs are listed by name only. */
function folderAndItem(real: string): [string, string] {
  const parts = real.split("/");
  const cut = parts.findIndex((s) => s.startsWith(".") || s === "node_modules");
  if (cut >= 0) return [parts.slice(0, cut).join("/"), `${parts[cut]}/`];
  return [dirname(real), basename(real)];
}

const TOOL_LINE: Record<string, string> = {
  timeout: "`timeout` is not installed on this Mac. Run the command without it.",
  python: "`python` is not on this Mac's PATH. Use `python3`, or the project's virtual environment.",
};

/** The bullets a draft adds, most useful first. Empty when no miss is a file or a command. */
export function draftLines(misses: Miss[]): string[] {
  const folders = new Map<string, Set<string>>();
  const started = new Set<string>();
  const tools = new Set<string>();
  for (const m of misses) {
    if (m.kind === "tool") tools.add(m.name);
    if (m.kind !== "folder") continue;
    if (m.startedIn) started.add(m.startedIn);
    if (m.real === m.startedIn) continue;
    const [dir, item] = folderAndItem(m.real);
    folders.set(dir, (folders.get(dir) ?? new Set()).add(item));
  }
  const shown = (dir: string) => (dir === "." || dir === "" ? "the project's top folder" : `\`${dir}/\``);
  const lines = [...folders.entries()].map(([dir, items]) => {
    const names = [...items].sort();
    return `- ${shown(dir)} holds ${names.slice(0, 6).map((n) => `\`${n}\``).join(", ")}.`;
  });
  for (const s of started) {
    lines.push(
      `- Sessions often start inside \`${s}/\`. ` +
        `Paths in this file are from the project's top folder, so check \`pwd\` first.`,
    );
  }
  for (const t of [...tools].sort()) lines.push(`- ${TOOL_LINE[t] ?? `\`${t}\` is not installed on this Mac.`}`);
  return lines;
}

const MARK = { start: "<!-- watchful:file-map -->", end: "<!-- /watchful:file-map -->" };

/** The section Watchful saves, between markers so it can be replaced or undone. */
export const fileMapBlock = (lines: string[]): string =>
  [MARK.start, "## Where things live", "", ...lines, MARK.end].join("\n");

/** The file's text with the section added at the end, or put in place of the one Watchful saved before. */
export function withBlock(text: string | null, block: string): string {
  const s = text ?? "";
  const a = s.indexOf(MARK.start);
  const b = s.indexOf(MARK.end);
  if (a >= 0 && b > a) return s.slice(0, a) + block + s.slice(b + MARK.end.length);
  const body = s.replace(/\s+$/, "");
  return body ? `${body}\n\n${block}\n` : `${block}\n`;
}

/** The file's text without Watchful's section, or undefined when the markers are gone. */
export function withoutBlock(text: string): string | undefined {
  const a = text.indexOf(MARK.start);
  const b = text.indexOf(MARK.end);
  if (a < 0 || b < a) return undefined;
  const before = text.slice(0, a).replace(/\s+$/, "");
  const after = text.slice(b + MARK.end.length).trim();
  const rest = [before, after].filter(Boolean).join("\n\n");
  return rest ? `${rest}\n` : "";
}
