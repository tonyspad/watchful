/**
 * Saved reviews (ADR-0041 item 4): one file per `/watchful:review` in ~/.watchful/reviews/self/<day>-<n>.json.
 * `review-input` opens the record with what was asked and the numbers at that moment. The report is read back
 * later from the reviewer's own transcript, which Claude Code keeps beside the session that asked. No model.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Applied } from "../fixes/index.js";
import { claudeProjectsDir, sessionFile } from "../transcript/index.js";
import { parseJsonl, PRIVATE_FILE, privateDir, readJsonOr, writeAtomic } from "../util/fs.js";
import { DAY_MS, localDay } from "../util/time.js";
import { parseReport, type Level, type ParsedReport, type Scorer } from "./report.js";

/** The numbers behind a review when it was asked for, so a later one can be compared with it. */
export interface Numbers {
  /** One session. */
  prompts?: number;
  toolCalls?: number;
  peakContext?: number;
  compactions?: number;
  /** A week: its first day, the sessions in it, how many passed 200k or compacted, and the ones scored. */
  since?: string;
  sessions?: number;
  past200k?: number;
  compacted?: number;
  scored?: string[];
}

/** The user's verdict on one score, saved when they name one. `level` is the level they would have given. */
export interface ScoreMark {
  session?: string;
  scorer: Scorer;
  mark: "agree" | "disagree" | "unsure";
  level?: Level;
  why?: string;
}

export type Overall = "right" | "partly" | "wrong";

export interface Marks {
  at: string;
  /** The user's words, as typed after `/watchful:mark`. */
  said: string;
  /** Their verdict on the review as a whole (ADR-0043 item 1). Missing when their words gave none. */
  overall?: Overall;
  scores: ScoreMark[];
  /** A week's three questions. A missing answer is no input, never a guess. */
  answers?: { best?: string; worst?: string; wanted?: string };
  /** Whether the user called a week's de-risking part useful (ADR-0054 item 8). Missing when they did not say. */
  derisk?: "useful" | "not useful";
}

/**
 * A fix a week review offered beside its risk lines (ADR-0054 item 5), numbered within the review. It keeps
 * what it was drafted from, so a yes drafts it again against the file as it is then.
 */
export interface OfferedFix {
  n: number;
  kind: "file-map" | "ask-rules";
  project: string;
  file: string;
  /** What a yes adds, as the review showed it. */
  lines: string[];
  /** A file map: the project's top folder and the missing-file flags it is drafted from, by hash. */
  root?: string;
  flags?: string[];
  /** Ask rules: the tripwire rule ids they answer. */
  patterns?: string[];
  answer?: "yes" | "no";
  at?: string;
  applied?: Applied;
}

/** What became of the rule a review offered. */
interface RuleDecision {
  at: string;
  status: "applied" | "refused";
  /** The line was added outside Watchful, so Watchful cannot undo it. */
  byHand?: boolean;
  note?: string;
  applied?: Applied;
}

/** The user's answer on a habit or a rule a review gave, once its before and after was shown. */
export interface Verdict {
  at: string;
  on: "habit" | "rule";
  answer: "keep" | "change" | "drop";
  /** A habit only: whether the user says they tried it. Missing when they did not say. */
  tried?: boolean;
  /** The user's words. */
  why?: string;
}

export interface SavedReview {
  id: string;
  /** When the review was asked for. */
  at: string;
  /** The session that ran the command; the reviewer's transcript is kept under it. */
  sessionId: string;
  cwd?: string;
  scope: "session" | "week";
  /** The user's words after the command. */
  asked: string;
  numbers?: Numbers;
  /** Set once the reviewer's report is read back. */
  agentId?: string;
  report?: ParsedReport;
  marks?: Marks;
  decision?: RuleDecision;
  /** At most one per habit and one per rule: a later answer takes the place of an earlier one. */
  verdicts?: Verdict[];
  /** The fixes a week review offered with its risk lines. */
  fixes?: OfferedFix[];
}

const dir = (home: string): string => join(home, "reviews", "self");
const fileOf = (home: string, id: string): string => join(dir(home), `${id}.json`);

/** Every saved review, oldest first. */
export async function loadReviews(home: string): Promise<SavedReview[]> {
  const names = (await readdir(dir(home)).catch(() => [] as string[])).filter((n) => n.endsWith(".json"));
  const all = await Promise.all(names.map((n) => readJsonOr<SavedReview | null>(join(dir(home), n), null)));
  return all.filter((r): r is SavedReview => Boolean(r?.id)).sort((a, b) => a.at.localeCompare(b.at));
}

export const writeReview = (home: string, r: SavedReview): Promise<void> =>
  writeAtomic(fileOf(home, r.id), `${JSON.stringify(r, null, 2)}\n`);

/** Save a new review under the next free id for its day. Two sessions asking at once get different ids. */
export async function openReview(home: string, r: Omit<SavedReview, "id">): Promise<SavedReview> {
  await privateDir(dir(home));
  const day = localDay(new Date(r.at));
  for (let n = 1; ; n++) {
    const saved = { id: `${day}-${n}`, ...r };
    try {
      await writeFile(fileOf(home, saved.id), `${JSON.stringify(saved, null, 2)}\n`, { flag: "wx", mode: PRIVATE_FILE });
      return saved;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

interface Found { agentId: string; at: string; cwd?: string; asked: string; text: string }

type Rec = { type?: string; timestamp?: string; cwd?: string; message?: { content?: unknown } };
type Part = { type?: string; text?: string };

function parts(r: Rec | undefined): Part[] {
  return Array.isArray(r?.message?.content) ? (r.message.content as Part[]) : [];
}

/** One reviewer transcript as a finished report; undefined while the reviewer is still working. */
function readReport(agentId: string, jsonl: string): Found | undefined {
  const recs = parseJsonl<Rec>(jsonl);
  const last = recs.filter((r) => r.type === "assistant").pop();
  const text = parts(last).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n").trim();
  if (!text || parts(last).some((b) => b.type === "tool_use") || !recs[0]?.timestamp) return undefined;
  const first = recs[0].message?.content;
  const asked = /^The user asked: (.*)$/m.exec(typeof first === "string" ? first : "")?.[1] ?? "";
  return { agentId, at: recs[0].timestamp, cwd: recs[0].cwd, asked, text };
}

/** The finished reports of every reviewer that ran under one session, oldest first. */
async function reviewerReports(projectsDir: string, sessionId: string): Promise<Found[]> {
  const main = await sessionFile(projectsDir, sessionId);
  if (!main) return [];
  const sub = join(dirname(main), sessionId, "subagents");
  const out: Found[] = [];
  for (const name of await readdir(sub).catch(() => [] as string[])) {
    const agentId = /^agent-(.+)\.meta\.json$/.exec(name)?.[1];
    if (!agentId) continue;
    const meta = await readJsonOr<{ agentType?: string }>(join(sub, name), {});
    if (meta.agentType !== "watchful:reviewer") continue;
    const found = readReport(agentId, await readFile(join(sub, `agent-${agentId}.jsonl`), "utf8").catch(() => ""));
    if (found) out.push(found);
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** How long a review that was asked for is still looked for, and how far apart two clocks may read. */
const LOOK_DAYS = 7;
const SLACK_MS = 5_000;

/**
 * Read back every finished report not saved yet, for the sessions with a review still waiting and the ones
 * named. A report joins the latest waiting review its session asked for before it started; one with no such
 * review (asked before reviews were saved) gets a record of its own. Returns the reviews that gained a report.
 */
export async function saveReports(
  home: string,
  sessionIds: string[] = [],
  projectsDir = claudeProjectsDir(),
  now = new Date(),
): Promise<SavedReview[]> {
  const all = await loadReviews(home);
  const done = new Set(all.map((r) => r.agentId).filter(Boolean));
  const fresh = (r: SavedReview) => !r.agentId && now.getTime() - Date.parse(r.at) < LOOK_DAYS * DAY_MS;
  const sessions = new Set([...all.filter(fresh).map((r) => r.sessionId), ...sessionIds]);
  const gained: SavedReview[] = [];
  for (const sessionId of sessions) {
    for (const f of await reviewerReports(projectsDir, sessionId)) {
      if (done.has(f.agentId)) continue;
      const report = parseReport(f.text);
      const asks = all.filter(
        (r) => r.sessionId === sessionId && !r.agentId && Date.parse(r.at) <= Date.parse(f.at) + SLACK_MS,
      );
      let r = asks.pop();
      if (r) Object.assign(r, { agentId: f.agentId, report, cwd: r.cwd ?? f.cwd });
      else {
        r = await openReview(home, {
          at: f.at,
          sessionId,
          cwd: f.cwd,
          scope: report.scope,
          asked: f.asked,
          agentId: f.agentId,
          report,
        });
        all.push(r);
      }
      await writeReview(home, r);
      gained.push(r);
    }
  }
  return gained;
}
