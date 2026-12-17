/**
 * A week counted across projects, sessions open at once, and models (ADR-0058 items 3 to 5). No model call.
 * The same counts feed the week review's data and the weekly note the hook shows the user, which reads them
 * from `week.json` so the hook does not digest a week of transcripts at a prompt.
 */
import { join } from "node:path";
import { readJsonOr, writeAtomic } from "../util/fs.js";
import type { NoteLine } from "../util/note.js";
import { plural } from "../util/text.js";
import { DAY_MS, localDay } from "../util/time.js";
import { HEAVY_CONTEXT, type SessionDigest, type WeekDigest } from "./index.js";

/** A session is open from each prompt until this long after Claude's last message for it. */
const OPEN_TAIL_MS = 30 * 60_000;
/** Projects and models listed by name; the rest are counted in one closing line. */
const TOP_PROJECTS = 5;
const TOP_MODELS = 4;

interface ProjectCount {
  name: string;
  sessions: number;
  tokens: number;
  heavy: number;
}

interface ModelCount {
  model: string;
  sessions: number;
  calls: number;
  tokens: number;
  /** Tokens in the sessions that ended in the 7 days before, when any did. */
  before?: number;
}

export interface WeekStats {
  /** When these were counted, and the start of the week they cover. */
  at: string;
  since: string;
  sessions: number;
  heavy: number;
  /** Largest first. */
  projects: ProjectCount[];
  models: ModelCount[];
  /** The most sessions open at the same time, and on how many days two or more were. */
  atOnce: number;
  daysAtOnce: number;
  tokens: number;
}

/** Tokens a session read and wrote, over every model. Zero for a hand-built digest with no usage. */
const tokensOf = (d: SessionDigest): number =>
  Object.values(d.modelUse ?? {}).reduce((a, u) => a + u.read + u.written, 0);

/** `claude-opus-5-5-20261101` reads as `opus-5-5`. */
const shortModel = (m: string): string => m.replace(/^claude-/, "").replace(/-\d{8}$/, "");

/** 931, 62k, 3.7M, 1.2B. */
function k(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${Math.round(n / 1000)}k`;
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M`;
  return `${(n / 1e9).toFixed(1)}B`;
}

const share = (part: number, whole: number): string => (whole ? `${Math.round((100 * part) / whole)}%` : "0%");

/** The stretches a session was open inside the week, merged. */
function openSpans(d: SessionDigest, from: number): [number, number][] {
  const spans = d.prompts
    .filter((p) => p.at)
    .map((p): [number, number] => [Date.parse(p.at!), Date.parse(p.at!) + p.seconds * 1000 + OPEN_TAIL_MS])
    .filter(([, end]) => end > from)
    .map(([a, b]): [number, number] => [Math.max(a, from), b])
    .sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else out.push([...s]);
  }
  return out;
}

/** The most sessions open at one moment, and the days on which two or more were. */
export function atOnce(sessions: SessionDigest[], since: string): { most: number; days: number } {
  const from = Date.parse(since);
  const marks: [number, number][] = [];
  for (const d of sessions) for (const [a, b] of openSpans(d, from)) marks.push([a, 1], [b, -1]);
  // A session that closes at the instant another opens does not overlap it.
  marks.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let open = 0;
  let most = 0;
  const days = new Set<string>();
  for (const [at, step] of marks) {
    open += step;
    if (open > most) most = open;
    if (open >= 2) days.add(localDay(new Date(at)));
  }
  return { most, days: days.size };
}

export function weekStats(w: WeekDigest, now = new Date()): WeekStats {
  const projects = new Map<string, ProjectCount>();
  const models = new Map<string, ModelCount>();
  for (const d of w.sessions) {
    const p = projects.get(d.project) ?? { name: d.project, sessions: 0, tokens: 0, heavy: 0 };
    p.sessions++;
    p.tokens += tokensOf(d);
    if (d.peakContext >= HEAVY_CONTEXT) p.heavy++;
    projects.set(d.project, p);
    for (const [name, u] of Object.entries(d.modelUse ?? {})) {
      const m = models.get(name) ?? { model: name, sessions: 0, calls: 0, tokens: 0 };
      m.sessions++;
      m.calls += u.calls;
      m.tokens += u.read + u.written;
      models.set(name, m);
    }
  }
  if (w.previous?.length) {
    for (const m of models.values()) m.before = 0;
    for (const d of w.previous) {
      for (const [name, u] of Object.entries(d.modelUse ?? {})) {
        const m = models.get(name) ?? { model: name, sessions: 0, calls: 0, tokens: 0 };
        m.before = (m.before ?? 0) + u.read + u.written;
        models.set(name, m);
      }
    }
  }
  const { most, days } = atOnce(w.sessions, w.since);
  const byTokens = <T extends { tokens: number; sessions: number }>(a: T, b: T) =>
    b.tokens - a.tokens || b.sessions - a.sessions;
  return {
    at: now.toISOString(),
    since: w.since,
    sessions: w.sessions.length,
    heavy: w.sessions.filter((d) => d.peakContext >= HEAVY_CONTEXT).length,
    projects: [...projects.values()].sort(byTokens),
    models: [...models.values()].sort(byTokens),
    atOnce: most,
    daysAtOnce: days,
    tokens: w.sessions.reduce((a, d) => a + tokensOf(d), 0),
  };
}

/** The comparison lines of a week's data, for the reviewer: per project, open at once, per model. At most 12. */
export function compareLines(st: WeekStats): string[] {
  const lines: string[] = [];
  if (st.projects.length > 1) {
    lines.push("Per project (tokens are what Claude read and wrote):");
    for (const p of st.projects.slice(0, TOP_PROJECTS)) {
      lines.push(
        `- ${p.name}: ${plural(p.sessions, "session")}, ${k(p.tokens)} tokens (${share(p.tokens, st.tokens)}), ` +
          `${p.heavy} past ${k(HEAVY_CONTEXT)}`,
      );
    }
    const rest = st.projects.slice(TOP_PROJECTS);
    if (rest.length) {
      lines.push(
        `- and ${plural(rest.length, "more project")}: ${plural(rest.reduce((a, p) => a + p.sessions, 0), "session")}`,
      );
    }
  }
  if (st.atOnce >= 2) {
    lines.push(
      `Open at once: up to ${st.atOnce} sessions at the same time; 2 or more on ${plural(st.daysAtOnce, "day")}.`,
    );
  }
  const used = st.models.filter((m) => m.sessions);
  if (used.length) {
    lines.push("Per model (counts only; which model to use is the user's call):");
    for (const m of used.slice(0, TOP_MODELS)) {
      const before = m.before === undefined ? "" : `; the week before: ${k(m.before)}`;
      lines.push(
        `- ${shortModel(m.model)}: ${plural(m.sessions, "session")}, ${m.calls.toLocaleString("en-US")} calls, ` +
          `${k(m.tokens)} tokens (${share(m.tokens, st.tokens)})${before}`,
      );
    }
  }
  return lines;
}

/**
 * The weekly note's numbers, as the labeled lines the user reads in the terminal (ADR-0060 item 1): one line
 * on sessions and, when more than one project or model shared the week, one on where the tokens went.
 */
export function noteNumbers(st: WeekStats): NoteLine[] {
  const sessions = [`${st.sessions} in ${plural(st.projects.length, "project")}`];
  if (st.heavy) sessions.push(`${st.heavy} passed ${k(HEAVY_CONTEXT)} tokens`);
  if (st.atOnce >= 2) sessions.push(`up to ${st.atOnce} open at once`);
  const tokens: string[] = [];
  const top = st.projects[0];
  if (top && st.projects.length > 1 && st.tokens) tokens.push(`${top.name} used ${share(top.tokens, st.tokens)}`);
  const used = st.models.filter((m) => m.sessions && st.tokens);
  if (used.length > 1) {
    tokens.push(
      `by model: ${used
        .slice(0, TOP_MODELS)
        .map((m) => `${shortModel(m.model)} ${share(m.tokens, st.tokens)}`)
        .join(", ")}`,
    );
  }
  const lines: NoteLine[] = [["Sessions", `${sessions.join("; ")}.`]];
  if (tokens.length) lines.push(["Tokens", `${tokens.join("; ")}.`]);
  return lines;
}

const statsPath = (home: string) => join(home, "week.json");

export async function saveWeekStats(home: string, st: WeekStats): Promise<void> {
  await writeAtomic(statsPath(home), `${JSON.stringify(st, null, 2)}\n`);
}

/** The saved counts when they are no older than `maxAgeMs`; undefined otherwise, so a stale week is never shown. */
export async function readWeekStats(
  home: string,
  now = new Date(),
  maxAgeMs = 2 * DAY_MS,
): Promise<WeekStats | undefined> {
  const st = await readJsonOr<WeekStats | undefined>(statsPath(home), undefined);
  if (!st || typeof st.at !== "string" || !Array.isArray(st.projects) || !Array.isArray(st.models)) return undefined;
  return now.getTime() - Date.parse(st.at) <= maxAgeMs ? st : undefined;
}
