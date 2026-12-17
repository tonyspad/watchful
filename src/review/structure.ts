/**
 * The file structure check every week review carries (ADR-0054 item 4): for each project the week's sessions
 * worked in, what would be lost or exposed by one bad day, read from the folder and from git with no model.
 * One finding leads per project, the most serious, with the change that removes it. Counts for the user to
 * judge; nothing here changes a file.
 */
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { SessionDigest } from "../digest/index.js";
import { run } from "../util/proc.js";
import { repoRoot } from "../util/repo.js";
import { plural } from "../util/text.js";
import { DAY_MS } from "../util/time.js";
import { shortDay } from "./changes.js";

/** Work is counted as left behind once it has sat this long: a day's open changes are ordinary. */
const STALE_DAYS = 7;
const MAX_PROJECTS = 2;
/** At most this many changed paths are dated, so a folder with thousands of new files stays fast. */
const MAX_DATED = 300;

const ENV_FILE = /(^|\/)\.env(\.[\w-]+)?$/;
const ENV_SAMPLE = /example|sample|template|dist$/i;

/** One thing found in a project: a short name, the sentence for the user, and the change that removes it. */
interface Finding { id: string; what: string; fix: string }

export interface Checked { root: string; project: string; findings: Finding[] }

/** What the check reads from a folder. Tests hand in their own. */
export interface Probe {
  isRepo: boolean;
  hasNotes: boolean;
  /** Env files at the top that git would add: present, not ignored, not a sample. */
  envOpen: string[];
  /** Env files git already tracks. */
  envTracked: string[];
  hasRemote: boolean;
  /** Commits on no remote, with the day of the oldest. */
  unpushed: { n: number; oldest?: number };
  /** Changed or new paths not committed for `STALE_DAYS` or more, with the day of the oldest. */
  stale: { n: number; oldest?: number };
}

type ReadProbe = (root: string, now: number) => Promise<Probe>;

async function git(root: string, args: string[]): Promise<string | undefined> {
  const out = await run("git", ["-C", root, ...args], { maxBuffer: 64 * 1024 * 1024 }).catch(() => undefined);
  return out?.stdout;
}

const lines = (s: string | undefined): string[] => (s ?? "").split("\n").filter(Boolean);
const isSecretFile = (path: string): boolean => ENV_FILE.test(path) && !ENV_SAMPLE.test(basename(path));

/** Paths `git status` lists that were last touched `STALE_DAYS` ago or more. */
async function staleWork(root: string, now: number): Promise<Probe["stale"]> {
  const paths = lines(await git(root, ["status", "--porcelain"])).map((l) =>
    l.slice(3).replace(/^.* -> /, "").replace(/^"|"$/g, ""),
  );
  let n = 0;
  let oldest: number | undefined;
  for (const p of paths.slice(0, MAX_DATED)) {
    const at = (await stat(join(root, p)).catch(() => undefined))?.mtimeMs;
    if (at === undefined || now - at < STALE_DAYS * DAY_MS) continue;
    n++;
    oldest = Math.min(oldest ?? at, at);
  }
  return { n, oldest };
}

/** The folder as it is now. */
export const readProbe: ReadProbe = async (root, now) => {
  const isRepo = existsSync(join(root, ".git"));
  const hasNotes = existsSync(join(root, "CLAUDE.md"));
  const none = { hasRemote: false, unpushed: { n: 0 }, stale: { n: 0 }, envOpen: [], envTracked: [] };
  if (!isRepo) return { isRepo, hasNotes, ...none };
  const top = (await readdir(root).catch(() => [] as string[])).filter(isSecretFile);
  const envOpen: string[] = [];
  for (const f of top) if ((await git(root, ["check-ignore", "-q", f])) === undefined) envOpen.push(f);
  const envTracked = lines(await git(root, ["ls-files"])).filter(isSecretFile);
  const hasRemote = lines(await git(root, ["remote"])).length > 0;
  const ahead = hasRemote
    ? lines(await git(root, ["log", "--branches", "--not", "--remotes", "--format=%ct"])).map(Number)
    : [];
  const unpushed = { n: ahead.length, oldest: ahead.length ? Math.min(...ahead) * 1000 : undefined };
  return {
    isRepo,
    hasNotes,
    envOpen: envOpen.filter((f) => !envTracked.includes(f)),
    envTracked,
    hasRemote,
    unpushed,
    stale: await staleWork(root, now),
  };
};

/** Finding names, most serious first. */
const ORDER = [
  "keys in git",
  "keys not ignored",
  "no git",
  "no remote",
  "not pushed",
  "old uncommitted work",
  "no CLAUDE.md",
];

const day = (ms: number | undefined): string => (ms === undefined ? "" : shortDay(new Date(ms).toISOString()));

/** A probe's findings, most serious first: keys exposed, then work with one copy, then work left behind. */
export function findings(p: Probe, now: number): Finding[] {
  const out: Finding[] = [];
  const add = (id: string, what: string, fix: string) => out.push({ id, what, fix });
  if (p.envTracked.length) {
    const f = p.envTracked[0];
    add(
      "keys in git",
      `${f} is saved in git, so its keys go wherever the repo goes`,
      `git rm --cached ${f}, add it to .gitignore, and replace the keys`,
    );
  }
  if (p.envOpen.length) {
    add(
      "keys not ignored",
      `${p.envOpen[0]} is not in .gitignore, so the next "git add" of everything would commit its keys`,
      `add ${p.envOpen[0]} to .gitignore`,
    );
  }
  if (!p.isRepo) {
    add(
      "no git",
      "it is not a git repo, so a bad edit or a delete cannot be rolled back",
      "git init, then a first commit",
    );
  } else if (!p.hasRemote) {
    add("no remote", "it has no remote, so the only copy is on this Mac", "push it to a private GitHub repo");
  }
  const old = (at: number | undefined) => at !== undefined && now - at >= STALE_DAYS * DAY_MS;
  if (old(p.unpushed.oldest)) {
    add(
      "not pushed",
      `${plural(p.unpushed.n, "commit")} only on this Mac, the oldest from ${day(p.unpushed.oldest)}`,
      "git push",
    );
  }
  if (p.stale.n) {
    const what =
      `${plural(p.stale.n, "file")} changed or new and not committed for ${STALE_DAYS} days or more, ` +
      `the oldest from ${day(p.stale.oldest)}`;
    add("old uncommitted work", what, "commit them, delete them, or add them to .gitignore");
  }
  if (!p.hasNotes) {
    add("no CLAUDE.md", "it has no CLAUDE.md, so each session starts without the project's rules", "type /init there");
  }
  return out;
}

/**
 * The folders to check: each repo the sessions worked in, and a folder outside any repo unless it only holds
 * them. A folder that is gone, or outside the home folder, is left out.
 */
export function projectRoots(sessions: SessionDigest[], userHome = homedir()): string[] {
  const roots = new Set<string>();
  for (const d of sessions) {
    const cwd = d.cwd?.replace(/\/+$/, "");
    if (!cwd || cwd === userHome || !cwd.startsWith(`${userHome}/`) || !existsSync(cwd)) continue;
    roots.add(repoRoot(cwd, userHome) ?? cwd);
  }
  const all = [...roots];
  return all.filter((r) => !all.some((x) => x !== r && x.startsWith(`${r}/`))).sort();
}

/** Each folder's findings, the project with the most serious one first. */
export async function checkProjects(roots: string[], now: Date, read: ReadProbe = readProbe): Promise<Checked[]> {
  const out: Checked[] = [];
  for (const root of roots) {
    out.push({ root, project: basename(root), findings: findings(await read(root, now.getTime()), now.getTime()) });
  }
  const rank = (c: Checked): number => (c.findings.length ? ORDER.indexOf(c.findings[0].id) : ORDER.length);
  return out.sort((a, b) => rank(a) - rank(b));
}

const HEAD = "File structure check";

/**
 * The check as data points: always a first line with what was checked, then the 2 projects with the most
 * serious findings, one line each, and the rest by name with their finding.
 */
export function structureLines(checked: Checked[]): string[] {
  const found = checked.filter((c) => c.findings.length);
  const names = checked.map((c) => c.project).join(", ");
  if (!checked.length) return [`${HEAD}: no project folder to check this week.`];
  if (!found.length) return [`${HEAD}: ${plural(checked.length, "project")} checked (${names}). Nothing to de-risk.`];
  const out = [
    `${HEAD}: ${plural(checked.length, "project")} checked (${names}), ${found.length} with something to de-risk.`,
  ];
  for (const c of found.slice(0, MAX_PROJECTS)) {
    const [top, ...rest] = c.findings;
    const also = rest.length ? ` Also: ${rest.map((f) => f.id).join(", ")}.` : "";
    out.push(`  ${c.project}: ${top.what}. To fix: ${top.fix}.${also}`);
  }
  const more = found.slice(MAX_PROJECTS).map((c) => `${c.project} (${c.findings.map((f) => f.id).join(", ")})`);
  if (more.length) out.push(`  Not shown for room: ${more.join("; ")}.`);
  return out;
}
