/**
 * Commits made while sessions share a folder (ADR-0048): how many a week's sessions made, how many named their
 * paths on the commit, and how many carried a file another session had written. Several sessions in one clone
 * share its staging area, so a commit with no paths holds whatever any of them staged. A commit is matched to
 * the session whose commit command holds its subject; its files come from git. Counts for the user to judge.
 * The carried count is a floor: it sees files written with Edit or Write, not files a script made.
 */
import { basename, join } from "node:path";
import { PEER_MESSAGE, type PromptDigest, type SessionDigest } from "../digest/index.js";
import { COMMIT } from "../digest/signals.js";
import type { CommitRun } from "../digest/trace.js";
import { run } from "../util/proc.js";
import { repoRoot } from "../util/repo.js";
import { plural, pushTo } from "../util/text.js";
import { shortDay } from "./changes.js";
import type { KeptSkill } from "./kept.js";

/** A commit in the repo: when it was made, its subject line, and the files it holds. */
export interface RepoCommit {
  sha: string;
  at: number;
  subject: string;
  files: string[];
}

type ReadCommits = (root: string, since: Date) => Promise<RepoCommit[]>;

/** A commit a session of the week made. */
interface Made {
  commit: RepoCommit;
  by: SessionDigest;
  run: CommitRun;
  /** The commit command named its paths after `--`. */
  named: boolean;
  /** Another session was at work in the folder in the half hour before. */
  alongside: boolean;
  /** Files in the commit that another session wrote and this one never named. */
  theirs: string[];
}

interface SharedFolder {
  project: string;
  made: Made[];
  sent: number;
  received: number;
}

const ALONGSIDE_MS = 30 * 60_000;
/** How far back another session's write to a file still makes the file theirs. */
const THEIRS_MS = 48 * 3_600_000;
/** A commit command and the commit it made are this close in time. */
const MATCH_MS = 20 * 60_000;
const SLACK_MS = 60_000;
/** How much of a subject line is looked for in the command, and the least that can identify a commit. */
const SUBJECT_CHARS = 50;
const SUBJECT_MIN = 12;
/** At or above this share of commits naming their paths, nothing is recommended. */
const NAMED_ENOUGH = 0.9;
const MAX_FOLDERS = 2;

const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/g;

/**
 * Whether a commit command names its paths (`git commit -- a b`). Read from the commit to the end of that shell
 * statement, with quoted text (the message) emptied, so a `--` inside a message or a later command is not one.
 */
export function namesPaths(command: string): boolean {
  const at = command.search(COMMIT);
  if (at < 0) return false;
  const statement = command.slice(at).replace(QUOTED, '""').replace(/\\\n/g, " ").split(/[;&|\n]|<</)[0];
  return /\s--\s+\S/.test(statement);
}

/** The repo's commits since a time, newest first, each with its files. Empty when the folder is not a repo. */
const gitCommits: ReadCommits = async (root, since) => {
  const args = ["-C", root, "log", `--since=${since.toISOString()}`, "--name-only", "--format=%x00%h%x09%ct%x09%s"];
  const out = await run("git", args, { maxBuffer: 64 * 1024 * 1024 }).catch(() => undefined);
  if (!out) return [];
  return out.stdout.split("\0").slice(1).map((block) => {
    const [head, ...files] = block.split("\n");
    const [sha, seconds, ...subject] = head.split("\t");
    return { sha, at: Number(seconds) * 1000, subject: subject.join("\t"), files: files.filter(Boolean) };
  });
};

/** The session and command that made a commit: the command holds the subject and ran closest to it in time. */
function maker(c: RepoCommit, sessions: SessionDigest[]): { by: SessionDigest; run: CommitRun } | undefined {
  const key = c.subject.slice(0, SUBJECT_CHARS);
  if (key.length < SUBJECT_MIN) return undefined;
  let best: { by: SessionDigest; run: CommitRun; gap: number } | undefined;
  for (const by of sessions) {
    for (const r of by.trace?.commits ?? []) {
      const gap = Math.abs(Date.parse(r.at) - c.at);
      if (gap < MATCH_MS && r.command.includes(key) && (!best || gap < best.gap)) best = { by, run: r, gap };
    }
  }
  return best;
}

/** At work in the half hour before `t`: a prompt started by then whose work ran into that half hour. */
function activeBefore(d: SessionDigest, t: number): boolean {
  return d.prompts.some((p) => {
    const start = Date.parse(p.at ?? "");
    return start <= t && start + (p.seconds || 0) * 1000 >= t - ALONGSIDE_MS;
  });
}

function namedBy(d: SessionDigest, file: string, t: number): boolean {
  const at = d.trace?.named.get(basename(file));
  return at !== undefined && Date.parse(at) <= t + SLACK_MS;
}

function wroteBefore(d: SessionDigest, path: string, t: number): boolean {
  const w = d.trace?.wrote.get(path);
  return Boolean(w) && Date.parse(w![0]) <= t + SLACK_MS && Date.parse(w![1]) >= t - THEIRS_MS;
}

/** The commits the folder's sessions made, oldest first. A commit no session's command explains is left out. */
function madeIn(root: string, sessions: SessionDigest[], commits: RepoCommit[]): Made[] {
  const out: Made[] = [];
  for (const commit of commits) {
    const m = maker(commit, sessions);
    if (!m) continue;
    const others = sessions.filter((d) => d !== m.by);
    const theirs = commit.files.filter(
      (f) => !namedBy(m.by, f, commit.at) && others.some((d) => wroteBefore(d, join(root, f), commit.at)),
    );
    const alongside = others.some((d) => activeBefore(d, commit.at));
    out.push({ commit, by: m.by, run: m.run, named: namesPaths(m.run.command), alongside, theirs });
  }
  return out.sort((a, b) => a.commit.at - b.commit.at);
}

const isPeerMessage = (p: PromptDigest): boolean => p.kind === "event" && p.text === PEER_MESSAGE;

/** Each repo that 2 or more of the sessions worked in and committed to, most commits beside another session first. */
export async function sharedFolders(
  sessions: SessionDigest[],
  since: Date,
  read: ReadCommits = gitCommits,
): Promise<SharedFolder[]> {
  const byRoot = new Map<string, SessionDigest[]>();
  for (const d of sessions) if (d.cwd) pushTo(byRoot, repoRoot(d.cwd) ?? d.cwd, d);
  const out: (SharedFolder & { alongside: number })[] = [];
  for (const [root, group] of byRoot) {
    if (group.length < 2 || !group.some((d) => d.trace?.commits.length)) continue;
    const made = madeIn(root, group, await read(root, since));
    const received = group.reduce((n, d) => n + d.prompts.filter(isPeerMessage).length, 0);
    const sent = group.reduce((n, d) => n + (d.trace?.sent ?? 0), 0);
    out.push({ project: basename(root), made, sent, received, alongside: made.filter((m) => m.alongside).length });
  }
  return out.filter((f) => f.alongside > 0).sort((a, b) => b.alongside - a.alongside);
}

/** A plugin's skill is recorded as `plugin:name`. */
const isSkill = (loaded: string, name: string): boolean => loaded === name || loaded.endsWith(`:${name}`);

/** The kept skill that covers committing and was loaded before the most commits: "ship was loaded before 3 of 9." */
function skillNote(made: Made[], kept: KeptSkill[]): string {
  const loads = kept
    .filter((k) => k.words?.has("commit"))
    .map((k) => ({ name: k.name, n: made.filter((m) => m.run.skills.some((s) => isSkill(s, k.name))).length }))
    .sort((a, b) => b.n - a.n)[0];
  return loads ? ` The ${loads.name} skill was loaded before ${loads.n} of ${made.length}.` : "";
}

/**
 * The lines for one folder; none when no commit carried another session's file, so a clean week adds nothing.
 * The change is named while fewer than 9 in 10 commits name their paths.
 */
function folderLines(f: SharedFolder, kept: KeptSkill[]): string[] {
  const n = f.made.length;
  const beside = f.made.filter((m) => m.alongside).length;
  const named = f.made.filter((m) => m.named);
  const carried = f.made.filter((m) => m.theirs.length);
  const head =
    `Sessions sharing ${f.project}: ${plural(n, "commit")} this week, ` +
    `${beside} made while another session was active.`;
  const messages = f.sent + f.received ? [`  Messages between sessions: ${f.sent} sent, ${f.received} received.`] : [];
  if (!carried.length) return [];
  const last = carried[carried.length - 1];
  const day = shortDay(new Date(last.commit.at).toISOString());
  const both = named.filter((m) => m.theirs.length).length;
  const ofNamed = `${both || "None"} of those carried another session's file.`;
  const out = [
    head,
    `  ${plural(carried.length, "commit")} carried a file another session had edited. ` +
      `The latest: ${last.commit.sha} (${day}), ${plural(last.theirs.length, "file")}.`,
    `  Paths named on the commit: ${named.length} of ${n}.${named.length ? ` ${ofNamed}` : ""}`,
  ];
  if (named.length < n * NAMED_ENOUGH) {
    const fix = "  To change: name the paths on every commit here (git commit -- <paths>), ";
    out.push(`${fix}so a commit holds only its own files.${skillNote(f.made, kept)}`);
  }
  return [...out, ...messages];
}

/** The lines a week review carries for the folders its sessions shared, 2 folders at most. */
export async function sharedLines(
  sessions: SessionDigest[],
  since: Date,
  kept: KeptSkill[] = [],
  read: ReadCommits = gitCommits,
): Promise<string[]> {
  const folders = await sharedFolders(sessions, since, read);
  return folders.slice(0, MAX_FOLDERS).flatMap((f) => folderLines(f, kept));
}
