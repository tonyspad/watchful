/**
 * What followed Watchful's handoff note, for a week review (ADR-0052). The audit log says when a note was given
 * and in which session; the session's digest says what happened next. A note is followed by a handoff when one
 * was written in that session within 15 minutes of it, and by a compaction when the user typed `/compact` within
 * 15 minutes of Claude's reply to the prompt the note came with (the `/compact` line is the reply's last line).
 * Counted from transcripts at review time, so it sees any tool or skill, and notes given before this was built.
 */
import { join } from "node:path";
import type { SessionDigest } from "../digest/index.js";
import { HANDOFF } from "../hook/handoff.js";
import { readJsonl } from "../util/fs.js";
import { DAY_MS, isoDay } from "../util/time.js";

export interface Note { at: number; sessionId: string }
type Followed = "handoff" | "compact" | "nothing";

/** The note's bar (ADR-0041 item 5): 1 in 5 followed, judged once this many were given. */
const BAR = { share: 0.2, enough: 20 };

/** The hook writes its audit entry a moment after the prompt's own record. */
const CLOCK_SLACK_MS = 5_000;

/** Every handoff note given at or after `since`, oldest first. The audit log keeps one file per UTC day. */
export async function notesSince(home: string, since: number, now = new Date()): Promise<Note[]> {
  const out: Note[] = [];
  for (let day = since; isoDay(new Date(day)) <= isoDay(now); day += DAY_MS) {
    const entries = await readJsonl<{ kind?: string; ts?: string; sessionId?: string }>(
      join(home, "audit", `${isoDay(new Date(day))}.jsonl`),
    );
    for (const e of entries) {
      const at = Date.parse(e.ts ?? "");
      if (e.kind === "handoff-recommended" && e.sessionId && at >= since) out.push({ at, sessionId: e.sessionId });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** When Claude finished answering the prompt the note came with; the note's own time when no prompt matches. */
function replyEnd(note: Note, d: SessionDigest): number {
  const before = d.prompts.filter((p) => p.at && Date.parse(p.at) <= note.at + CLOCK_SLACK_MS);
  const p = before[before.length - 1];
  return p?.at ? Math.max(note.at, Date.parse(p.at) + p.seconds * 1000) : note.at;
}

/** What the session did after one note. `d` is the note's session, when the week holds it. */
export function followed(note: Note, d?: SessionDigest): Followed {
  if (!d) return "nothing";
  const soon = (at: string, from: number) => Date.parse(at) >= note.at && Date.parse(at) - from <= HANDOFF.followMs;
  if (d.handoffs?.some((at) => soon(at, note.at))) return "handoff";
  const end = replyEnd(note, d);
  return d.compacts?.some((c) => c.typed && soon(c.at, end)) ? "compact" : "nothing";
}

/** One data point for a week review: notes given and what followed them. Nothing when none was given. */
export function noteLines(notes: Note[], sessions: SessionDigest[]): string[] {
  if (!notes.length) return [];
  const byId = new Map(sessions.map((d) => [d.sessionId, d]));
  const all = notes.map((n) => followed(n, byId.get(n.sessionId)));
  const count = (x: Followed) => all.filter((y) => y === x).length;
  const done = notes.length - count("nothing");
  const inSessions = new Set(notes.map((n) => n.sessionId)).size;
  const verdict = notes.length < BAR.enough
    ? `Under ${BAR.enough} notes is too few to tell.`
    : `That is ${done / notes.length >= BAR.share ? "at or over" : "under"} the bar.`;
  return [
    `Watchful gave its handoff note ${notes.length} times in ${inSessions} sessions ` +
      `(a session carrying 2.5 times a fresh one): ${done} followed, ` +
      `${count("handoff")} by a handoff written within 15 minutes and ` +
      `${count("compact")} by a /compact the user typed after the reply; ${count("nothing")} by neither. ` +
      `The bar is 1 in 5 followed. ${verdict}`,
  ];
}
