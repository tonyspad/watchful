/**
 * First run and the start of each session (docs/ux/README.md, "The journey"). The plugin's SessionStart hook asks
 * `sessionStart` what to do: on the very first session it shows one line and starts the 30-day backfill; later,
 * it refreshes a scan older than a day so skill suggestions keep up. The backfill is the zero-token scan
 * (about 9 s for 30 days on the first user's Mac), so it runs right away in a detached process with no idle wait.
 */
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { parkConnectorOffers } from "../connectors/index.js";
import { scan, writeScan, type ScanResult } from "../scan/index.js";
import { parkSkillIdeas } from "../offers/index.js";
import { claudeProjectsDir } from "../transcript/index.js";
import { isOff } from "../off/index.js";
import { tidyHome, type Tidied } from "../tidy/index.js";
import { readJsonOr, writeAtomic } from "../util/fs.js";
import { digestWeek } from "../digest/index.js";
import { saveWeekStats, weekStats } from "../digest/week.js";
import { DAY_MS, localDay } from "../util/time.js";

/**
 * What a new user reads once, at their first session: one line per thing Watchful does, each with the command
 * to type or the moment it happens (ADR-0056 item 1). Shown to the user only, so it costs no tokens.
 */
export const FIRST_RUN_LINE = [
  "Watchful is on. It runs inside Claude Code on this machine and has no server of its own. What it does:",
  "- Reviews how you work with Claude. Run /watchful:week for your last 7 days, " +
    "or /watchful:review for the current session.",
  "- Turns repeated work into skills. It offers when you repeat a routine, " +
    "or run /watchful:skill right after the work.",
  "- Keeps sessions affordable. When a session grows large, Claude recommends a handoff note " +
    "or a /compact instruction. No command is needed.",
  "- Checks your projects for risks, such as keys committed to git or a project with no backup. " +
    "This check is part of every week review.",
  "To pause its notes, run /watchful:quiet. To turn it off, run /watchful:off.",
].join("\n");

/** A scan older than this is refreshed at the next session start. */
export const RESCAN_MS = DAY_MS;

/** How long an unfinished backfill is left alone before a session start tries the scan again. */
export const BACKFILL_GRACE_MS = 10 * 60_000;

interface FirstRun {
  startedAt: string;
  scannedAt?: string;
  sessions?: number;
}

const firstRunPath = (home: string) => join(home, "first-run.json");

export async function readFirstRun(home: string): Promise<FirstRun | null> {
  return readJsonOr<FirstRun | null>(firstRunPath(home), null);
}

async function writeFirstRun(home: string, r: FirstRun): Promise<void> {
  await writeAtomic(firstRunPath(home), `${JSON.stringify(r, null, 2)}\n`);
}

/** When the newest scan report was written; null when there is none. */
async function lastScanAt(home: string): Promise<number | null> {
  const dir = join(home, "reports");
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => /^scan-.*\.json$/.test(f)).sort();
  if (!files.length) return null;
  return (await stat(join(dir, files[files.length - 1]))).mtimeMs;
}

interface StartPlan {
  /** Shown to the user, never to Claude, so it costs no tokens. */
  message?: string;
  /** The detached job to start, if any. */
  job?: "first-run" | "scan";
}

/**
 * What a new session should do. Records the first run before returning, so two sessions starting together show the
 * line once.
 */
export async function sessionStart(home: string, now = new Date()): Promise<StartPlan> {
  if (await isOff(home)) return {};
  const first = await readFirstRun(home);
  if (!first) {
    await writeFirstRun(home, { startedAt: now.toISOString() });
    return { message: FIRST_RUN_LINE, job: "first-run" };
  }
  // The backfill is still running; a second scan beside it would only repeat it.
  if (!first.scannedAt && now.getTime() - Date.parse(first.startedAt) < BACKFILL_GRACE_MS) return {};
  const last = await lastScanAt(home);
  return last === null || now.getTime() - last >= RESCAN_MS ? { job: "scan" } : {};
}

/**
 * The 30-day scan: park the routines with no skill as skill offers and the unused connectors as connector offers
 * (ADR-0061), and save the scan.
 */
export async function scanAndSave(
  home: string,
  days = 30,
): Promise<{ result: ScanResult; offers: string[]; connectorOffers: string[]; file: string; tidied: Tidied }> {
  const result = await scan(claudeProjectsDir(), days);
  const offers = await parkSkillIdeas(home, result.skillCandidates);
  const connectorOffers = await parkConnectorOffers(home, result.connectors);
  // The week's counts, for the weekly note: the hook reads them from a file, never from the transcripts.
  await saveWeek(home).catch(() => undefined);
  const file = await writeScan(result, join(home, "reports"));
  // Once a day is often enough to keep the folder private and to delete what is out of date (src/tidy).
  const tidied = await tidyHome(home);
  return { result, offers, connectorOffers, file, tidied };
}

/** Count the last 7 days across projects and models, with the 7 days before for the change, and save it. */
async function saveWeek(home: string, now = new Date()): Promise<void> {
  const since = new Date(`${localDay(new Date(now.getTime() - 6 * DAY_MS))}T00:00`).toISOString();
  await saveWeekStats(home, weekStats(await digestWeek(home, since, undefined, { previous: true }), now));
}

/** The first-run job: the backfill. */
export async function firstRun(home: string): Promise<FirstRun> {
  const prior = (await readFirstRun(home)) ?? { startedAt: new Date().toISOString() };
  const { result } = await scanAndSave(home);
  const done: FirstRun = { ...prior, scannedAt: result.generatedAt, sessions: result.corpus.sessions };
  await writeFirstRun(home, done);
  return done;
}
