/**
 * Feedback log (docs/ux/README.md "Feedback framework"): each `/watchful:feedback` note, review asked for,
 * `/watchful:quiet` and `/watchful:share` appends one line to ~/.watchful/feedback/events.jsonl. Lines carry
 * counts, never chat text; a `/watchful:feedback` note has no other home, so its line keeps the text. The file
 * may also hold kinds the removed local page wrote (tap, open, view, cta, undo, chat, vote, ask): they are
 * still read and counted in the share export, and nothing writes them now.
 */
import { join } from "node:path";
import { appendPrivate, readJsonl, writeAtomic } from "../util/fs.js";
import { plural } from "../util/text.js";
import { DAY_MS, localDay } from "../util/time.js";

interface FeedbackEvent {
  at: string;
  /**
   * Written today. quiet: `/watchful:quiet`. note: `/watchful:feedback`, the one kind that carries the user's
   * own words. review: `/watchful:review`. share: `/watchful:share` wrote an export.
   * Written only by the removed local page, still read. tap: a banner was tapped. open: the page was opened
   * with no banner before it. view: a theme page loaded. cta: Approve, Not now, or Never. undo: an applied fix
   * was undone. chat: the user asked a question. vote: the user picked one of two side-by-side answers. ask:
   * a question typed as a command.
   */
  kind: "tap" | "open" | "view" | "cta" | "undo" | "chat" | "vote" | "quiet" | "note" | "ask" | "review" | "share";
  themeId?: string;
  /** The theme's kind and pattern, so counts per lever survive a theme id changing. */
  theme?: string;
  pattern?: string;
  cta?: string;
  /** chat: length of the question in characters. */
  chars?: number;
  /** vote: the model picked, or "same". */
  pick?: string;
  /** quiet: "session" or "today". */
  scope?: string;
  /** note: the user's words, the only home for them. */
  text?: string;
}

const file = (home: string) => join(home, "feedback", "events.jsonl");

/**
 * Appends one event. Never throws: a full disk must not break the command that sent it. False when it was not
 * written.
 */
export async function logFeedback(home: string, e: Omit<FeedbackEvent, "at"> & { at?: string }): Promise<boolean> {
  try {
    await appendPrivate(file(home), `${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`);
    return true;
  } catch {
    return false;
  }
}

/** Every event, oldest first; torn lines are skipped. */
export const readFeedback = (home: string) => readJsonl<FeedbackEvent>(file(home));

/**
 * `/watchful:share`: counts per event kind, per theme pattern and button, and
 * the user's own `/watchful:feedback` notes. No transcripts, prompts, paths, or chat text. The user sends the file.
 */
interface ShareExport {
  schemaVersion: 1;
  at: string;
  since?: string;
  days: number;
  kinds: Record<string, number>;
  /** "<theme kind>/<pattern>" -> button or event -> count. */
  themes: Record<string, Record<string, number>>;
  notes: { at: string; text: string }[];
}

export function shareExport(events: FeedbackEvent[], now = new Date()): ShareExport {
  const kinds: Record<string, number> = {};
  const themes: Record<string, Record<string, number>> = {};
  for (const e of events) {
    kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
    if (!e.theme) continue;
    const row = (themes[`${e.theme}/${e.pattern ?? ""}`] ??= {});
    const key = e.kind === "cta" ? e.cta ?? "cta" : e.kind;
    row[key] = (row[key] ?? 0) + 1;
  }
  const since = events[0]?.at;
  return {
    schemaVersion: 1,
    at: now.toISOString(),
    since,
    days: since ? Math.max(1, Math.ceil((now.getTime() - Date.parse(since)) / DAY_MS)) : 0,
    kinds,
    themes,
    notes: events.filter((e) => e.kind === "note" && e.text).map((e) => ({ at: e.at, text: e.text! })),
  };
}


/** Write the export next to the log and say what is in it. */
export async function writeShare(home: string, now = new Date()): Promise<{ path: string; summary: string }> {
  const x = shareExport(await readFeedback(home), now);
  const path = join(home, "feedback", `share-${localDay(now)}.json`);
  await writeAtomic(path, `${JSON.stringify(x, null, 2)}\n`);
  await logFeedback(home, { kind: "share" });
  const n = Object.values(x.kinds).reduce((a, b) => a + b, 0);
  return {
    path,
    summary:
      `${plural(n, "event")} over ${plural(x.days, "day")}, counted by kind and by theme, ` +
      `plus ${plural(x.notes.length, "feedback note")} you wrote. No transcripts, prompts, file paths, or chat text.`,
  };
}
