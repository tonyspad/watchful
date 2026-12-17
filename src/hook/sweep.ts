/**
 * Out-of-date handoff notes are moved out of the way (ADR-0059). Watchful hands out the path a handoff note is
 * written to (./handoff.ts, handoffPath) and stops pointing at a note after 24 hours (./resume.ts), so a note
 * older than that is never read again. Left alone they pile up, and in a project's .scratch folder they show
 * as uncommitted work.
 *
 * At session start, a note at one of those paths that was last changed 7 or more days ago is moved to
 * ~/.watchful/trash/handoffs, where it is kept 30 days and then deleted. In a project's .scratch folder only a
 * note Watchful saw Claude write is moved (./handoff.ts, knownHandoffNotes): a file the user put there by hand
 * stays, whatever its name. A note tracked in git is the user's record and stays. The Claude memory folder is
 * never touched: a resume point there is one file, updated in place. Nothing here can block a session: a file
 * that will not move is skipped.
 */
import { existsSync } from "node:fs";
import { readdir, rename, stat, unlink, utimes } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { isOff } from "../off/index.js";
import { forgetMissingNotes, knownHandoffNotes, notePath } from "./handoff.js";
import { startInput } from "./resume.js";
import { privateDir } from "../util/fs.js";
import { run } from "../util/proc.js";
import { repoRoot } from "../util/repo.js";
import { note } from "../util/note.js";
import { plural, tilde } from "../util/text.js";
import { DAY_MS } from "../util/time.js";

export const SWEEP = {
  /** A note last changed this many days ago is out of date: 7 times the longest resume window. */
  afterDays: 7,
  /** How long a moved note is kept before it is deleted for good. */
  keepDays: 30,
  /** The git call runs inside a hook with a 5 second timeout. */
  gitTimeoutMs: 2000,
};

/** The name handoffPath gives a note in a project's .scratch folder. */
const SCRATCH_NOTE = /^handoff-\d{4}-\d{2}-\d{2}[^/]*\.md$/;

/** Where moved notes wait before they are deleted. */
export const trashDir = (home: string): string => join(home, "trash", "handoffs");

/** Names of the files in `dir` that pass `keep` and were last changed before `before`. A missing folder is empty. */
async function filesBefore(dir: string, keep: (name: string) => boolean, before: number): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: string[] = [];
  for (const name of names.filter(keep)) {
    const s = await stat(join(dir, name)).catch(() => null);
    if (s?.isFile() && s.mtimeMs < before) out.push(name);
  }
  return out;
}

/**
 * The files under .scratch that git tracks, as paths from `cwd`. Empty outside a repo. Null when the folder is
 * in a repo and git did not answer: then nothing can be told apart, and the folder is left alone.
 */
async function trackedInScratch(cwd: string): Promise<Set<string> | null> {
  try {
    const { stdout } = await run("git", ["-C", cwd, "ls-files", "--", ".scratch"], { timeout: SWEEP.gitTimeoutMs });
    return new Set(stdout.split("\n").filter(Boolean));
  } catch {
    return repoRoot(cwd) ? null : new Set();
  }
}

/** The out-of-date notes in the project's .scratch folder that Claude wrote and git does not track. */
async function scratchNotes(home: string, cwd: string, before: number): Promise<string[]> {
  const dir = join(cwd, ".scratch");
  const old = await filesBefore(dir, (n) => SCRATCH_NOTE.test(n), before);
  if (!old.length) return [];
  const known = await knownHandoffNotes(home);
  const names: string[] = [];
  for (const n of old) if (known.has(await notePath(join(dir, n)))) names.push(n);
  if (!names.length) return [];
  const tracked = await trackedInScratch(cwd);
  if (!tracked) return [];
  return names.filter((n) => !tracked.has(`.scratch/${n}`)).map((n) => join(dir, n));
}

/** Move one note into the trash folder, dated now so the keep period starts at the move. False if it would not move. */
async function moveToTrash(from: string, trash: string, name: string, now: Date): Promise<boolean> {
  const to = existsSync(join(trash, name)) ? join(trash, `${now.getTime()}-${name}`) : join(trash, name);
  try {
    await rename(from, to);
    await utimes(to, now, now);
    return true;
  } catch {
    return false;
  }
}

/** Delete what has waited in the trash folder for the keep period. */
async function emptyOldTrash(trash: string, now: Date): Promise<void> {
  for (const name of await filesBefore(trash, () => true, now.getTime() - SWEEP.keepDays * DAY_MS)) {
    await unlink(join(trash, name)).catch(() => undefined);
  }
}

/**
 * Move every out-of-date handoff note: the ones in this project's .scratch folder and the ones in
 * ~/.watchful/handoffs, whatever project they were for. Returns how many moved.
 */
export async function sweepHandoffs(home: string, cwd: string | undefined, now = new Date()): Promise<number> {
  const before = now.getTime() - SWEEP.afterDays * DAY_MS;
  const trash = trashDir(home);
  await emptyOldTrash(trash, now);
  const own = join(home, "handoffs");
  const moves = [
    ...(cwd ? await scratchNotes(home, cwd, before) : []).map((path) => ({
      path,
      name: `${basename(cwd!)}-${basename(path)}`,
    })),
    ...(await filesBefore(own, (n) => n.endsWith(".md"), before)).map((name) => ({ path: join(own, name), name })),
  ];
  if (!moves.length) return 0;
  await privateDir(trash);
  let moved = 0;
  for (const m of moves) if (await moveToTrash(m.path, trash, m.name, now)) moved++;
  await forgetMissingNotes(home).catch(() => undefined);
  return moved;
}

/** The note the user sees when handoff notes were moved (ADR-0058 item 1). Nothing to do, so it has no "Next". */
export const sweepMessage = (moved: number, home: string, userHome = homedir()): string =>
  note(
    `moved ${plural(moved, "handoff note")} older than ${SWEEP.afterDays} days.`,
    ["Where", `${tilde(trashDir(home), userHome)} (kept ${SWEEP.keepDays} days)`],
  );

interface SweepPlan {
  /** Shown to the user. */
  message?: string;
  moved: number;
  cwd?: string;
}

/**
 * What a session start sweeps: `raw` is the SessionStart hook's input. Only a new session or a /clear sweeps,
 * the same two starts that look for a note to resume. Off means nothing moves (ADR-0029).
 */
export async function sweepPlan(home: string, raw: string, now = new Date()): Promise<SweepPlan> {
  const input = startInput(raw);
  if (input === undefined) return { moved: 0 };
  if ((input.source !== "clear" && input.source !== "startup") || (await isOff(home))) return { moved: 0 };
  const moved = await sweepHandoffs(home, input.cwd, now);
  return { moved, cwd: input.cwd, message: moved ? sweepMessage(moved, home) : undefined };
}
