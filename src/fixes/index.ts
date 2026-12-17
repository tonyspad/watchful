/**
 * Fixes that write a file (ADR-0026): plan the text, save it only when the file is still what the plan was
 * drafted against, and keep the old text so Undo restores it. Three kinds: the file map for missing-file
 * flags, the "ask first" rules in Claude's settings (ADR-0027), and one line in an instructions file (ADR-0028).
 * A week review numbers them and `/watchful:mark` saves the yes (ADR-0054).
 * Transcripts are read, never written; what was read back is cached in ~/.watchful/fixes/calls.json.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { claudeProjectsDir, sessionFile } from "../transcript/index.js";
import { readJsonOr, writeAtomic, writeUserFile } from "../util/fs.js";
import type { FlagEntry } from "../audit/log.js";
import { rulesFor, withAskRules, withKey, withoutAskRules, withoutKey } from "./askrules.js";
import { classify, draftLines, fileMapBlock, withBlock, withoutBlock, type SkipWhy } from "./filemap.js";
import { withHabit, withoutHabit } from "./habits.js";
import { markUndone, pageFixes } from "./saved.js";
import { redactSecrets } from "../analysis/command.js";
import { pushTo } from "../util/text.js";

/** What a yes would save. */
interface PlanBase {
  file: string;
  /** The file's text now; null when it does not exist yet. */
  before: string | null;
  after: string;
  /** The lines of the file map, or the rules added. Empty when there is nothing to save. */
  lines: string[];
  /** Names this exact text. */
  digest: string;
}

/** Rules to add to `permissions.ask` in ~/.claude/settings.json (ADR-0027). */
interface AskPlan extends PlanBase {
  kind: "ask-rules";
  /** Why nothing is added: Claude already asks for all of them, or the settings file is not readable JSON. */
  empty?: "already" | "unreadable";
}

interface FileMapPlan extends PlanBase {
  kind: "file-map";
  /** Misses the lines are drafted from, out of all the misses. */
  used: number;
  total: number;
  left: Partial<Record<SkipWhy, number>>;
}

/** One habit line in the project's CLAUDE.md (ADR-0028). `lines` is empty when the line is already there. */
interface HabitPlan extends PlanBase {
  kind: "habit";
}

/** One key set to true in a project's `.claude/settings.local.json` (ADR-0061 item 3). `lines` holds the key. */
interface KeyPlan extends PlanBase {
  kind: "settings-key";
  /** Why nothing is added: the key is already true, or the file is not readable JSON. */
  empty?: "already" | "unreadable";
}

export type FixPlan = FileMapPlan | AskPlan | HabitPlan | KeyPlan;

/** A saved fix, kept so Undo can put the old text back. */
export interface Applied {
  at: string;
  file: string;
  before: string | null;
  after: string;
  /** The ask rules a settings fix added, so Undo can take out only those once the file changed. */
  rules?: string[];
  /** The habit line a mistake fix added, so Undo can take out only that line once the file changed. */
  habit?: string;
  /** The settings key a connector fix set, so Undo can take out only that key once the file changed. */
  key?: string;
  undoneAt?: string;
}

/** A Bash command or file path and the text the tool returned. */
interface Call { command: string; result?: string }

const cachePath = (home: string) => join(home, "fixes", "calls.json");

type Block = { type?: string; id?: string; tool_use_id?: string; input?: Record<string, unknown>; content?: unknown };

function resultText(c: unknown): string {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.map((x) => (x as { text?: string }).text ?? "").join("\n");
}

/** The calls with these ids in one transcript, read line by line so a long session is never loaded whole. */
async function readCalls(file: string, ids: Set<string>): Promise<Map<string, Call>> {
  const out = new Map<string, Call>();
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (![...ids].some((id) => line.includes(id))) continue;
    let content: unknown;
    try {
      content = (JSON.parse(line) as { message?: { content?: unknown } }).message?.content;
    } catch {
      continue;
    }
    for (const b of Array.isArray(content) ? (content as Block[]) : []) {
      if (b.type === "tool_use" && b.id && ids.has(b.id)) {
        const input = b.input ?? {};
        const command = redactSecrets(String(input.command ?? input.file_path ?? input.path ?? ""));
        out.set(b.id, { ...out.get(b.id), command });
      }
      if (b.type === "tool_result" && b.tool_use_id && ids.has(b.tool_use_id)) {
        out.set(b.tool_use_id, {
          command: out.get(b.tool_use_id)?.command ?? "",
          result: redactSecrets(resultText(b.content).slice(0, 4000)),
        });
      }
    }
  }
  return out;
}

/** Each flag's call, from the flag's own detail, the cache, or its transcript. Keyed by flag hash. */
async function callsFor(home: string, flags: FlagEntry[], projectsDir: string): Promise<Map<string, Call>> {
  const cache = await readJsonOr<Record<string, Call>>(cachePath(home), {});
  const bySession = new Map<string, FlagEntry[]>();
  for (const f of flags) {
    if (f.detail) cache[f.hash] = { command: f.evidence, result: f.detail };
    if (!cache[f.hash] && f.toolUseId) pushTo(bySession, f.sessionId, f);
  }
  for (const [sessionId, fs] of bySession) {
    const file = await sessionFile(projectsDir, sessionId);
    const calls = file ? await readCalls(file, new Set(fs.map((f) => f.toolUseId!))) : new Map<string, Call>();
    for (const f of fs) cache[f.hash] = calls.get(f.toolUseId!) ?? { command: f.evidence };
  }
  if (bySession.size) {
    await writeAtomic(cachePath(home), JSON.stringify(cache));
  }
  return new Map(flags.map((f) => [f.hash, cache[f.hash] ?? { command: f.evidence }]));
}

function trackedFiles(root: string | undefined): string[] {
  if (!root) return [];
  try {
    return execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

const digestOf = (file: string, before: string | null, after: string): string =>
  createHash("sha256").update(`${file}\u0000${before ?? ""}\u0000${after}`).digest("hex").slice(0, 16);

export interface PlanOpts { projectsDir?: string; userHome?: string }

/** The project's CLAUDE.md, or the user's when there is no project. */
const notesFile = (root: string | undefined, userHome: string): string =>
  root ? join(root, "CLAUDE.md") : join(userHome, ".claude", "CLAUDE.md");

/** The file map these missing-file flags draft for the project at `root`, or for the user's notes without one. */
export async function fileMapFor(
  home: string,
  flags: FlagEntry[],
  root: string | undefined,
  opts: PlanOpts = {},
): Promise<FileMapPlan> {
  const userHome = opts.userHome ?? homedir();
  const files = trackedFiles(root);
  const calls = await callsFor(home, flags, opts.projectsDir ?? claudeProjectsDir());
  const misses = flags.map((f) => {
    const c = calls.get(f.hash)!;
    return classify({ result: c.result, command: c.command, cwd: f.cwd ?? userHome, root, files, exists: existsSync });
  });
  const left: Partial<Record<SkipWhy, number>> = {};
  for (const m of misses) if (m.kind === "skip") left[m.why] = (left[m.why] ?? 0) + 1;
  const lines = draftLines(misses);
  const file = notesFile(root, userHome);
  const before = await readFile(file, "utf8").catch(() => null);
  const after = lines.length ? withBlock(before, fileMapBlock(lines)) : (before ?? "");
  const used = misses.filter((m) => m.kind !== "skip").length;
  return {
    kind: "file-map",
    file,
    before,
    after,
    lines,
    used,
    total: misses.length,
    left,
    digest: digestOf(file, before, after),
  };
}

/** The ask rules that would be added for these tripwire rule ids. */
export async function askRulesFor(patterns: string[], opts: PlanOpts = {}): Promise<AskPlan> {
  const file = join(opts.userHome ?? homedir(), ".claude", "settings.json");
  const before = await readFile(file, "utf8").catch(() => null);
  const { after, added } = withAskRules(before, rulesFor(patterns));
  let empty: AskPlan["empty"];
  if (after === undefined) empty = "unreadable";
  else if (!added.length) empty = "already";
  const text = after ?? before ?? "";
  return { kind: "ask-rules", file, before, after: text, lines: added, empty, digest: digestOf(file, before, text) };
}

/** One line a review offered and the user said yes to, for the habits section of an instructions file. */
export async function planLine(file: string, line: string): Promise<HabitPlan> {
  const before = await readFile(file, "utf8").catch(() => null);
  const { after, added } = withHabit(before, line);
  return { kind: "habit", file, before, after, lines: added ? [line] : [], digest: digestOf(file, before, after) };
}

/** The plan that sets `key` to true in `file`, a settings file. */
export async function settingKeyFor(file: string, key: string): Promise<KeyPlan> {
  const before = await readFile(file, "utf8").catch(() => null);
  const { after, added } = withKey(before, key);
  let empty: "unreadable" | "already" | undefined;
  if (after === undefined) empty = "unreadable";
  else if (!added) empty = "already";
  const text = after ?? before ?? "";
  return {
    kind: "settings-key", file, before, after: text, lines: added ? [key] : [],
    digest: digestOf(file, before, text), ...(empty ? { empty } : {}),
  };
}

/** Save the plan when the file still holds the text the plan was drafted against. */
export async function saveFix(plan: FixPlan, at = new Date()): Promise<Applied> {
  const now = await readFile(plan.file, "utf8").catch(() => null);
  const settings = plan.kind === "ask-rules" || plan.kind === "settings-key";
  const what = settings ? "Claude's settings" : "Your notes for Claude";
  if (now !== plan.before) throw new Error(`${what} changed since this was drafted. Ask again to see the new text.`);
  await writeUserFile(plan.file, plan.after);
  const rules = {
    "ask-rules": { rules: plan.lines },
    habit: { habit: plan.lines[0] },
    "settings-key": { key: plan.lines[0] },
    "file-map": {},
  }[plan.kind];
  return { at: at.toISOString(), file: plan.file, before: plan.before, after: plan.after, ...rules };
}

/** `text` without what the save added; undefined when that is gone. */
function withoutAdded(a: Applied, text: string): string | undefined {
  if (a.rules) return withoutAskRules(text, a.rules);
  if (a.habit) return withoutHabit(text, a.habit);
  if (a.key) return withoutKey(text, a.key);
  return withoutBlock(text);
}

function addedName(a: Applied): string {
  if (a.rules) return "rules Watchful added are";
  if (a.habit) return "line Watchful added is";
  if (a.key) return "setting Watchful added is";
  return "section Watchful added is";
}

/**
 * Put the old text back. When the file was edited after the save, remove only what Watchful added (its section,
 * its habit line, or its ask rules) and keep the edits; when that is gone too, change nothing.
 */
export async function undoFix(a: Applied): Promise<{ ok: true } | { ok: false; why: string }> {
  const now = await readFile(a.file, "utf8").catch(() => null);
  let next: string | null | undefined;
  if (now === a.after) next = a.before;
  else if (now !== null) next = withoutAdded(a, now);
  if (next === undefined) return { ok: false, why: `The ${addedName(a)} no longer there, so nothing was changed.` };
  if (next === "" && a.before === null) next = null;
  if (next === null) await unlink(a.file).catch(() => undefined);
  else await writeUserFile(a.file, next);
  return { ok: true };
}

/** Undo a fix approved on the local page, since removed (./saved.ts). Undefined when `id` is not one. */
export async function undoPageFix(home: string, id: string): Promise<string | undefined> {
  const fix = (await pageFixes(home)).find((f) => f.id === id);
  if (!fix) return undefined;
  const r = await undoFix(fix.applied);
  if (!r.ok) return r.why;
  await markUndone(home, id);
  return `Undone. ${fix.applied.file} has its old text back.`;
}
