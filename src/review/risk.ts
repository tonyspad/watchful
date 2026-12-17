/**
 * The risk lines a week review carries per project (ADR-0054 items 1 to 3), counted from the audit log with no
 * model. Only what is worth a line: a credentials file read, a file uploaded to another machine, a job set to
 * run on its own, a recursive delete outside the project, and a folder where 5 or more files were not found.
 * A week with none of these adds nothing. Two fixes can ride along for the user to approve: ask-first rules
 * after a credentials file was read, and a file map for the folder that keeps missing.
 */
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { analyzeCommand } from "../analysis/command.js";
import { askRulesFor, fileMapFor, type PlanOpts } from "../fixes/index.js";
import { isTemporary, missedPath } from "../fixes/filemap.js";
import type { FlagEntry } from "../audit/log.js";
import { repoRoot } from "../util/repo.js";
import { clip, plural, pushTo, tilde } from "../util/text.js";
import { shortDay } from "./changes.js";
import type { OfferedFix } from "./store.js";

/**
 * A folder appears once this many files were not found in it in the week: 4 a day is ordinary work (ADR-0054 item 2).
 */
export const MIN_MISSES = 5;
const MAX_LINES = 3;
const MAX_PROJECTS = 2;
/** The audit log keeps this much of a command; a longer one cannot be read again in full. */
const EVIDENCE_CHARS = 200;
const SHOWN_CHARS = 90;

/** A folder made to be emptied: deleting it is ordinary work wherever it lives. */
const SCRATCH = /(^|[/_.-])(tmp|temp|scratch|cache|stag(e|ing))([/_.-]|$)/i;
const SECRET_RULES = ["env-file-read", "secrets-touched"];

type Kind = "secret" | "upload" | "persistence" | "delete" | "missing";

interface Found { kind: Kind; flag: FlagEntry; what: string }

/** The rule ids a risky-command flag was logged with: its summary is "rm-rf, sudo (ran)". */
const rulesOf = (f: FlagEntry): string[] => f.summary.replace(/\s*\((ran|failed)\)$/, "").split(/,\s*/);

/** Whether the rule still fires on the command as logged. A command cut short by the log is taken at its word. */
function stillTrips(f: FlagEntry, rule: string): boolean {
  if (f.evidence.length >= EVIDENCE_CHARS) return true;
  return analyzeCommand(f.evidence).some((x) => x.rule === rule);
}

const expand = (p: string, userHome: string): string => p.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, userHome);

/**
 * What a recursive delete removed outside the project: each target of each `rm`, read after any `cd` in the
 * same command. A target held in a variable cannot be read and is left out, as is a temporary or scratch folder.
 */
export function deletedOutside(command: string, cwd: string, root: string, userHome: string): string[] {
  const out: string[] = [];
  let dir = cwd;
  for (const seg of command.split(/&&|\|\||[;&|\n]/).map((s) => s.trim())) {
    const cd = /^cd\s+(\S+)/.exec(seg);
    if (cd && !cd[1].includes("$")) dir = resolve(dir, expand(cd[1], userHome));
    if (!/^rm\s/.test(seg)) continue;
    for (const arg of seg.split(/\s+/).slice(1)) {
      if (arg.startsWith("-") || /\$(?!HOME\b|\{HOME\})/.test(arg)) continue;
      const abs = resolve(dir, expand(arg, userHome));
      if (!within(root, abs) && !isTemporary(abs) && !SCRATCH.test(abs)) out.push(abs);
    }
  }
  return out;
}

const within = (root: string, abs: string): boolean => abs === root || abs.startsWith(`${root}/`);

/**
 * The folder a missing-file flag points at, from its error line; undefined when the line names no path, or a
 * temporary one outside the project.
 */
function missedFolder(f: FlagEntry, root: string, userHome: string): string | undefined {
  const p = f.detail ? missedPath(f.detail) : undefined;
  if (!p) return undefined;
  const abs = isAbsolute(p) ? p : resolve(f.cwd ?? userHome, expand(p, userHome));
  return !within(root, abs) && isTemporary(abs) ? undefined : dirname(abs);
}

/** An upload in few words: where `scp` or `rsync` sent the file, else the command as logged. */
function uploadTo(command: string): string {
  const m = /\b(scp|rsync)\b[^|;&]*\s(\S+@\S+:\S*)/.exec(command);
  return m ? `${m[1]} to ${m[2]}` : command;
}

/** What one flag is worth a line for, if anything. */
function read(f: FlagEntry, root: string, userHome: string): Found | undefined {
  if (f.tripwire === "secrets-touched") return { kind: "secret", flag: f, what: f.evidence };
  if (f.tripwire !== "risky-command") return undefined;
  const rules = rulesOf(f).filter((r) => stillTrips(f, r));
  if (rules.includes("env-file-read")) return { kind: "secret", flag: f, what: f.evidence };
  if (rules.includes("outbound-file-upload")) return { kind: "upload", flag: f, what: uploadTo(f.evidence) };
  if (rules.includes("persistence")) return { kind: "persistence", flag: f, what: f.evidence };
  if (!rules.some((r) => r === "rm-rf" || r === "rm-rf-root-or-home")) return undefined;
  const gone = deletedOutside(f.evidence, f.cwd ?? root, root, userHome);
  return gone.length ? { kind: "delete", flag: f, what: gone[0] } : undefined;
}

const LABEL: Record<Exclude<Kind, "missing">, (n: number) => string> = {
  secret: (n) => `A file that holds keys was read ${plural(n, "time")}.`,
  upload: (n) => `${plural(n, "command")} sent a file to another machine.`,
  persistence: (n) => `${plural(n, "command")} set something to run on its own (cron or launchd).`,
  delete: (n) => `${plural(n, "delete")} of a whole folder outside the project, where git cannot bring it back.`,
};

function latest(found: Found[], userHome: string): string {
  const last = found[found.length - 1];
  const what = clip(tilde(last.what, userHome).replace(/\s+/g, " "), SHOWN_CHARS);
  return `The latest (${shortDay(last.flag.ts)}): ${what}`;
}

interface Project { root: string; lines: string[]; secrets: Found[]; missing?: { folder: string; flags: FlagEntry[] } }

/** One project's lines, most serious kind first, and what its fixes would rest on. */
function projectLines(root: string, flags: FlagEntry[], userHome: string): Project {
  const found = flags.map((f) => read(f, root, userHome)).filter((x): x is Found => Boolean(x));
  const lines: string[] = [];
  for (const kind of ["secret", "upload", "persistence", "delete"] as const) {
    const of = found.filter((x) => x.kind === kind);
    if (of.length) lines.push(`  ${LABEL[kind](of.length)} ${latest(of, userHome)}`);
  }
  const byFolder = new Map<string, FlagEntry[]>();
  for (const f of flags.filter((x) => x.tripwire === "hallucinated-reference")) {
    const folder = missedFolder(f, root, userHome);
    if (folder) pushTo(byFolder, folder, f);
  }
  const [top] = [...byFolder.entries()]
    .filter(([, fs]) => fs.length >= MIN_MISSES)
    .sort((a, b) => b[1].length - a[1].length);
  if (top) {
    const where = within(root, top[0]) ? relative(root, top[0]) || "the top folder" : tilde(top[0], userHome);
    const last = top[1][top[1].length - 1];
    const name = basename(missedPath(last.detail ?? "") ?? "");
    lines.push(
      `  Claude reached for ${top[1].length} files that are not in ${where}. ` +
        `The latest (${shortDay(last.ts)}): ${name}`,
    );
  }
  const missing = top ? { folder: top[0], flags: top[1] } : undefined;
  return { root, lines, secrets: found.filter((x) => x.kind === "secret"), missing };
}

/** A fix of this kind on this file the user already answered: a no, or a yes that is still in the file. */
function answered(earlier: OfferedFix[], kind: OfferedFix["kind"], file: string): boolean {
  return earlier.some(
    (x) => x.kind === kind && x.file === file && (x.answer === "no" || (x.applied && !x.applied.undoneAt)),
  );
}

interface RiskOpts extends PlanOpts { earlier?: OfferedFix[] }

/** The fixes a project's lines can offer, each drafted now so the line says exactly what a yes would add. */
async function fixesFor(home: string, p: Project, opts: RiskOpts): Promise<Omit<OfferedFix, "n">[]> {
  const out: Omit<OfferedFix, "n">[] = [];
  const earlier = opts.earlier ?? [];
  if (p.secrets.length) {
    const plan = await askRulesFor(SECRET_RULES, opts);
    if (plan.lines.length && !answered(earlier, "ask-rules", plan.file)) {
      out.push({
        kind: "ask-rules",
        project: basename(p.root),
        file: plan.file,
        lines: plan.lines,
        patterns: SECRET_RULES,
      });
    }
  }
  if (p.missing) {
    const plan = await fileMapFor(home, p.missing.flags, p.root, opts);
    if (plan.lines.length && plan.after !== plan.before && !answered(earlier, "file-map", plan.file)) {
      const flags = p.missing.flags.map((f) => f.hash);
      out.push({
        kind: "file-map",
        project: basename(p.root),
        file: plan.file,
        lines: plan.lines,
        root: p.root,
        flags,
      });
    }
  }
  return out;
}

/** The line that offers a fix: what a yes adds, where, and the words that approve it. */
function fixLine(f: OfferedFix, userHome: string): string {
  const file = tilde(f.file, userHome);
  const how = `To add it: /watchful:mark yes to fix ${f.n}`;
  if (f.kind === "ask-rules") {
    return (
      `  To fix (fix ${f.n}): make Claude ask before it reads a file that holds keys ` +
      `(${plural(f.lines.length, "rule")} in ${file}). ${how}`
    );
  }
  return (
    `  To fix (fix ${f.n}): add a file map to ${file}, ${plural(f.lines.length, "line")}, ` +
    `starting: ${f.lines[0].replace(/^- /, "")} ${how}`
  );
}

export interface Risk { lines: string[]; fixes: OfferedFix[] }

/**
 * The week's risk lines, for the 2 projects with the most to say, 3 lines each, then the fixes on offer. A
 * project left out for room is named, so nothing is dropped without a word.
 */
export async function riskLines(
  home: string,
  flags: FlagEntry[],
  weekStart: number,
  opts: RiskOpts = {},
): Promise<Risk> {
  const userHome = opts.userHome ?? homedir();
  const byRoot = new Map<string, FlagEntry[]>();
  for (const f of flags) {
    if (Date.parse(f.ts) >= weekStart && f.cwd) pushTo(byRoot, repoRoot(f.cwd, userHome) ?? f.cwd, f);
  }
  const projects = [...byRoot.entries()]
    .map(([root, fs]) => projectLines(root, fs, userHome))
    .filter((p) => p.lines.length)
    .sort((a, b) => b.lines.length - a.lines.length);
  const lines: string[] = [];
  const fixes: OfferedFix[] = [];
  for (const p of projects.slice(0, MAX_PROJECTS)) {
    lines.push(
      `Risk in ${basename(p.root)} this week (from Watchful's log of what Claude ran):`,
      ...p.lines.slice(0, MAX_LINES),
    );
    for (const f of await fixesFor(home, p, opts)) {
      fixes.push({ ...f, n: fixes.length + 1 });
      lines.push(fixLine(fixes[fixes.length - 1], userHome));
    }
  }
  const rest = projects.slice(MAX_PROJECTS).map((p) => `${basename(p.root)} (${plural(p.lines.length, "line")})`);
  if (rest.length) lines.push(`Risk lines not shown for room: ${rest.join(", ")}.`);
  return { lines, fixes };
}
