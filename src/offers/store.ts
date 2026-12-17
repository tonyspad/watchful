/**
 * The offer store: what an offer is, the numbers that pace its showings, and reading and writing the files
 * under ~/.watchful/offers/.
 */
import { join } from "node:path";
import { readDirJson, readJsonOr, writeAtomic } from "../util/fs.js";
import { HOME_PROJECT, repoName } from "../util/repo.js";
import { DAY_MS } from "../util/time.js";
import type { Applied } from "../fixes/index.js";

/** A parked offer that no moment has surfaced is shown after this long, at the next prompt in its project. */
export const DEADLINE_MS = 7 * DAY_MS;

/** A parked change and its reason are one line each, at most this long: Claude later reads them out. */
export const PARK_MAX_CHARS = { text: 500, why: 300 };

/** An offer that got no answer is shown this many times in all, `DEADLINE_MS` apart, then it stops. */
export const MAX_SHOWN = 2;

/**
 * A skill offer is shown this many times: twice as now, later or never, then once as a plain yes or no
 * (ADR-0053 item 4).
 */
export const SKILL_MAX_SHOWN = 3;

/** A showing of a skill offer with no saved answer after this long is saved as no reply (ADR-0053 item 3). */
export const NO_REPLY_MS = DAY_MS;
export const NO_REPLY = "no reply";

/** `covered`: an installed skill already does the routine, so there is nothing to offer (ADR-0053 item 2). */
export type Reply = "yes" | "no" | "later" | "covered";

export type ReviewMode = "ask" | "always" | "off";
export type ReviewSize = "full" | "short";

/** The week review's setting. An offer the old stop rule ended reads as off. */
export const modeOf = (o: Offer | undefined): ReviewMode => o?.mode ?? (o?.status === "refused" ? "off" : "ask");

/** The id of the week review's offer, and how many showings in a row with no review after end it (ADR-0051). */
export const REVIEW_OFFER = "week-review";
export const REVIEW_STOP_AFTER = 3;

export interface SkillIdea {
  /** The scan's name for the routine. */
  name: string;
  /** What a prompt must carry to count as the routine starting (`matchesIdea`). */
  match: string[];
  example: string;
  sessions: number;
  recentSessions: number;
  /** Names of the projects it was seen in lately. A project skill is offered only in these. */
  projects: string[];
  /**
   * A task skill lives in one project's `.claude/skills/`; a session skill in `~/.claude/skills/`
   * (ADR-0044 item 5).
   */
  scope: "project" | "user";
  /** A draft saved by the archived skill lab, to start from. */
  draft?: string;
}

/** One case of a blind pick (ADR-0046): a prompt of the user's, and what Claude would do with and without the skill. */
export interface PickCase {
  /** The prompt as the user typed it. */
  prompt: string;
  /** What tells this case from the others: the kind of file handed over, or the prompt's first words. */
  kind: string;
  /** Which side the run that followed the skill was shown on. Set by `pick add`, never printed before the result. */
  withSide?: "left" | "right";
  left?: string;
  right?: string;
  choice?: "left" | "right" | "same";
}

export interface Pick {
  /** A draft the user asked to change gets one more round. */
  round: number;
  cases: PickCase[];
  result?: "kept" | "not kept";
}

/** One project's claude.ai connectors over the scan's days (ADR-0061 item 1). */
export interface ConnectorUse {
  /** The connectors that loaded, by name. */
  names: string[];
  /** Calls per connector, only those called. */
  calls: Record<string, number>;
  /** Sessions the connectors loaded in, and all of the project's sessions. */
  sessions: number;
  total: number;
}

export interface Offer {
  schemaVersion: 1;
  id: string;
  /**
   * Absolute folder of the project the change belongs to. For a skill offer: the names in `skill.projects`, for
   * the list.
   */
  project: string;
  /** The change, in one sentence. */
  text: string;
  /** Why it was approved, with its numbers. */
  why: string;
  approvedAt: string;
  parkedAt: string;
  /** The moment the offer applies: a Bash command and its output, both as regular expression sources. */
  when?: { command: string; output: string };
  status: "parked" | "offered" | "done" | "refused" | "later" | "covered";
  /** `asked`: the user asked for the skill themselves (`/watchful:skill`); nothing was shown to them. */
  shown: {
    at: string;
    sessionId: string;
    reason: "moment" | "deadline" | "asked";
    project?: string;
    reply?: Reply;
    numbersOnly?: true;
  }[];
  answer?: { at: string; reply: Reply; note?: string };
  /** Set on a skill offer. */
  skill?: SkillIdea;
  /** Set on the week review's offer: shown in any project, again and again, each reply kept on its showing. */
  review?: true;
  /**
   * The week review's setting (ADR-0058 item 2): `ask` offers it weekly, `always` runs it weekly, `off` does
   * neither. Absent reads as `ask`, or `off` once the stop rule ended the offer.
   */
  mode?: ReviewMode;
  /** The size `always` runs: every session's short view plus 5 in full, or the short view alone. */
  size?: ReviewSize;
  /** The blind pick made before the skill is installed (ADR-0046). */
  pick?: Pick;
  /** Set on a connector offer (ADR-0061): the claude.ai connectors that load in the project and their use. */
  connectors?: ConnectorUse;
  /** The settings write a yes to a connector offer saved, kept so `/watchful:undo <id>` can put the old text back. */
  applied?: Applied;
  /**
   * When a week review said the installed skill's file is gone. It is not listed again while the file stays gone
   * (ADR-0056 item 5).
   */
  fileGone?: string;
}

export const dir = (home: string) => join(home, "offers");
const file = (home: string, id: string) => join(dir(home), `${id}.json`);

export async function listOffers(home: string): Promise<Offer[]> {
  return (await readDirJson<Offer>(dir(home))).filter((o) => o && typeof o.id === "string" && Array.isArray(o.shown));
}

/** One offer by id; undefined when there is none. */
export async function readOffer(home: string, id: string): Promise<Offer | undefined> {
  return readJsonOr<Offer | undefined>(file(home, id), undefined);
}

export async function save(home: string, o: Offer): Promise<void> {
  await writeAtomic(file(home, o.id), `${JSON.stringify(o, null, 2)}\n`);
}

export const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

export const inFolder = (cwd: string | undefined, folder: string): boolean =>
  Boolean(cwd) && (cwd === folder || cwd!.startsWith(`${folder}/`));

/** Whether an offer still waits for an answer. */
export const isOpen = (o: Offer): boolean => o.status === "parked" || o.status === "offered" || o.status === "later";

export const projectOf = (cwd: string | undefined): string => repoName(cwd) ?? HOME_PROJECT;

/** Whether a session in `cwd` is somewhere this offer may be shown. */
export function applies(o: Offer, cwd: string | undefined): boolean {
  if (o.review) return true;
  return o.skill ? o.skill.scope === "user" || o.skill.projects.includes(projectOf(cwd)) : inFolder(cwd, o.project);
}
