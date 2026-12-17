/**
 * Resume from a handoff note. A note is only useful if the next session reads it, and pasting its path by hand
 * is the step that gets skipped. When a session starts, Watchful looks for a handoff note written for this
 * folder and, if there is one, tells Claude where it is and tells the user to say go. After /clear the note must
 * be under 30 minutes old; a new session (the next morning) accepts one under 24 hours old. Claude cannot start
 * on its own, so the user still types one word.
 *
 * Three places are checked, the same three a note can land in: the project's .scratch folder and
 * ~/.watchful/handoffs (./handoff.ts, handoffPath), and the project's Claude memory folder, where a handoff
 * skill keeps its resume point. The newest file wins. With no fresh note nothing is added, so an ordinary
 * /clear or new session costs no tokens.
 *
 * A note in .scratch counts only when Watchful saw Claude write it on this machine (./handoff.ts,
 * knownHandoffNotes). The project folder can hold files the user never wrote, from a clone or a download, and
 * Claude is never pointed at one of those. The other two places are outside every project.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { claudeProjectsDir } from "../transcript/index.js";
import { isOff } from "../off/index.js";
import { isHandoffFile, knownHandoffNotes, notePath } from "./handoff.js";
import { NEXT, note as userNote } from "../util/note.js";
import { plural } from "../util/text.js";
import { DAY_MS } from "../util/time.js";

/** A note older than this belongs to earlier work, and a /clear after it is an ordinary one. */
export const RESUME_WINDOW_MS = 30 * 60_000;

/** A new session reaches back further: the note may have been written the evening before. */
export const START_WINDOW_MS = DAY_MS;

/** The marker a handoff skill puts at the top of its resume file. */
const RESUME_MARK = /RESUME POINT/;

interface ResumeNote {
  path: string;
  mtimeMs: number;
}

/** Files in `dir` whose name passes `keep` and that changed inside the window. A missing folder is empty. */
async function freshFiles(dir: string, keep: (name: string) => boolean, since: number): Promise<ResumeNote[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: ResumeNote[] = [];
  for (const name of names.filter(keep)) {
    const path = join(dir, name);
    const s = await stat(path).catch(() => null);
    if (s?.isFile() && s.mtimeMs >= since) out.push({ path, mtimeMs: s.mtimeMs });
  }
  return out;
}

/** The project's Claude memory folder: Claude Code names it after the path, every other character a dash. */
export const memoryDir = (cwd: string, projects = claudeProjectsDir()): string =>
  join(projects, cwd.replace(/[^A-Za-z0-9]/g, "-"), "memory");

/** Memory files that carry a resume point. The index is skipped: it only points at them. */
async function freshResumePoints(dir: string, since: number): Promise<ResumeNote[]> {
  const files = await freshFiles(dir, (n) => n.endsWith(".md") && n !== "MEMORY.md", since);
  const out: ResumeNote[] = [];
  for (const f of files) {
    const text = await readFile(f.path, "utf8").catch(() => "");
    if (RESUME_MARK.test(text)) out.push(f);
  }
  return out;
}

/** The fresh notes in the project's .scratch folder that Watchful saw Claude write. */
async function freshScratchNotes(home: string, cwd: string, since: number): Promise<ResumeNote[]> {
  const found = await freshFiles(join(cwd, ".scratch"), isHandoffFile, since);
  if (!found.length) return [];
  const known = await knownHandoffNotes(home);
  const out: ResumeNote[] = [];
  for (const f of found) if (known.has(await notePath(f.path))) out.push(f);
  return out;
}

/** The newest handoff note for this folder written inside the window, if any. */
export async function findResumeNote(
  home: string,
  cwd: string,
  now = new Date(),
  projects?: string,
  windowMs = RESUME_WINDOW_MS,
): Promise<ResumeNote | null> {
  const since = now.getTime() - windowMs;
  const project = `${basename(cwd)}-`;
  const found = [
    ...(await freshScratchNotes(home, cwd, since)),
    ...(await freshFiles(join(home, "handoffs"), (n) => n.startsWith(project) && n.endsWith(".md"), since)),
    ...(await freshResumePoints(memoryDir(cwd, projects), since)),
  ];
  // A file dated after now is a clock problem, not a fresh note.
  const fresh = found.filter((f) => f.mtimeMs <= now.getTime() + 60_000);
  return fresh.sort((a, b) => b.mtimeMs - a.mtimeMs)[0] ?? null;
}

/** "12 minutes ago", "9 hours ago": how old the note is, in the unit a person would use. */
const age = (note: ResumeNote, now: Date): string => {
  const minutes = Math.max(1, Math.round((now.getTime() - note.mtimeMs) / 60_000));
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  const hours = Math.round(minutes / 60);
  return `${plural(hours, "hour")} ago`;
};

/**
 * The line added to Claude's context. Kept short: it is paid for on every later call. The recap comes before
 * the work because the user may have lost the thread since the note was written. `written` says when, in words:
 * "just before this /clear" or "9 hours ago".
 */
const resumeContext = (note: ResumeNote, written = "just before this /clear"): string =>
  `Watchful: a handoff note for this folder was written ${written}: ${note.path}. ` +
  `When the user says go (or asks to resume), read it, open your reply with a short plain recap for the user ` +
  `(what the bigger effort is and why, what was just finished, where this sits in the backlog), ` +
  `then continue from its Next section. If they ask for something else, ignore this line.`;

/** The note the user sees. A new session says how old the handoff note is, since it may be from the day before. */
const resumeMessage = (note: ResumeNote, written = "just before this /clear"): string =>
  userNote(
    "a handoff note is waiting.",
    ["Note", `${basename(note.path)}, written ${written}`],
    [NEXT, "say go to pick it up."],
  );

/**
 * What the SessionStart hook receives that matters here. `source` is "clear" after /clear, "startup" for a new
 * session.
 */
interface StartInput {
  source?: string;
  cwd?: string;
}

/** The SessionStart hook's input, read from its JSON. Undefined when it is not JSON. */
export function startInput(raw: string): StartInput | undefined {
  try {
    return JSON.parse(raw) as StartInput;
  } catch {
    return undefined;
  }
}

interface ResumePlan {
  /** Shown to the user. */
  message?: string;
  /** Added to Claude's context. */
  context?: string;
}

/**
 * What a session start adds: nothing unless a fresh note exists, and nothing for a resumed or compacted session,
 * which already holds its context. Off means nothing (ADR-0029).
 */
export async function resumePlan(home: string, raw: string, now = new Date(), projects?: string): Promise<ResumePlan> {
  const input = startInput(raw);
  if (input === undefined) return {};
  const fresh = input.source === "startup";
  if ((input.source !== "clear" && !fresh) || !input.cwd || (await isOff(home))) return {};
  const note = await findResumeNote(home, input.cwd, now, projects, fresh ? START_WINDOW_MS : RESUME_WINDOW_MS);
  if (!note) return {};
  const written = fresh ? age(note, now) : undefined;
  return { message: resumeMessage(note, written), context: resumeContext(note, written) };
}
