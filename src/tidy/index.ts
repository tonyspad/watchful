/**
 * Keeps ~/.watchful private and bounded. Run by the daily scan, never by a hook.
 *
 * Private: every folder is set to 0700 and every file loses group and other access, which repairs what a version
 * before 0.3.0 wrote as 0755 and 0644. New files are already written private (src/util/fs.ts).
 *
 * Bounded: per-session state and scan reports older than `RETAIN_DAYS` are deleted. Both are rebuilt from the
 * transcripts, which Watchful never changes. Saved reviews, ratings, approved fixes and the activity log are the
 * user's record and are kept.
 */
import { chmod, lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { PRIVATE_DIR } from "../util/fs.js";
import { DAY_MS } from "../util/time.js";

/** State and scan reports last changed this many days ago are deleted. */
export const RETAIN_DAYS = 30;

/** Files in the state folder that are not one session's state, and are kept. */
const SHARED_STATE = new Set(["baseline.json"]);

/** Remove group and other access from everything under `dir`. Links are left alone. Returns how many changed. */
export async function makePrivate(dir: string): Promise<number> {
  const s = await lstat(dir).catch(() => null);
  if (!s || s.isSymbolicLink()) return 0;
  const mode = s.mode & 0o777;
  const want = s.isDirectory() ? PRIVATE_DIR : mode & 0o700;
  let changed = 0;
  if (mode !== want) {
    await chmod(dir, want).catch(() => undefined);
    changed++;
  }
  if (!s.isDirectory()) return changed;
  for (const name of await readdir(dir).catch(() => [] as string[])) changed += await makePrivate(join(dir, name));
  return changed;
}

/** Delete the files in `dir` that pass `old` and were last changed before `before`. Returns how many. */
async function deleteOld(dir: string, old: (name: string) => boolean, before: number): Promise<number> {
  let n = 0;
  for (const name of (await readdir(dir).catch(() => [] as string[])).filter(old)) {
    const s = await lstat(join(dir, name)).catch(() => null);
    if (!s?.isFile() || s.mtimeMs >= before) continue;
    await unlink(join(dir, name)).then(() => n++, () => undefined);
  }
  return n;
}

export interface Tidied {
  /** Folders and files whose access was narrowed. */
  madePrivate: number;
  /** Per-session state files deleted. */
  state: number;
  /** Scan reports deleted. */
  reports: number;
}

/** Make the folder private, then delete state and scan reports older than `RETAIN_DAYS`. */
export async function tidyHome(home: string, now = new Date()): Promise<Tidied> {
  const before = now.getTime() - RETAIN_DAYS * DAY_MS;
  return {
    madePrivate: await makePrivate(home),
    state: await deleteOld(join(home, "state"), (n) => n.endsWith(".json") && !SHARED_STATE.has(n), before),
    reports: await deleteOld(join(home, "reports"), (n) => /^scan-.*\.json$/.test(n), before),
  };
}

/** One line for the scan's log; empty when nothing changed. */
export function tidyLine(t: Tidied): string {
  const parts = [
    t.madePrivate ? `made ${t.madePrivate} files and folders private` : "",
    t.state ? `deleted ${t.state} session state files` : "",
    t.reports ? `deleted ${t.reports} scan reports` : "",
  ].filter(Boolean);
  return parts.length ? `tidy: ${parts.join(", ")} (state and reports older than ${RETAIN_DAYS} days)` : "";
}
