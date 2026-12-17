/**
 * One-line habits in an instructions file (ADR-0028): each line a review offers and the user approves goes inside
 * one section Watchful owns. Undo takes out only that line. Pure: takes the file's text, returns the new text.
 */

const HABITS = { start: "<!-- watchful:habits -->", end: "<!-- /watchful:habits -->", heading: "## Habits" };

/** The lines inside Watchful's habits section, or undefined when the markers are not there. */
function section(text: string): { a: number; b: number; lines: string[] } | undefined {
  const a = text.indexOf(HABITS.start);
  const b = text.indexOf(HABITS.end);
  if (a < 0 || b < a) return undefined;
  const lines = text.slice(a + HABITS.start.length, b).split("\n").filter((l) => l.startsWith("- "));
  return { a, b, lines };
}

const block = (lines: string[]): string => [HABITS.start, HABITS.heading, "", ...lines, HABITS.end].join("\n");

/** The file's text with the line in the habits section, adding the section at the end when there is none. */
export function withHabit(text: string | null, line: string): { after: string; added: boolean } {
  const s = text ?? "";
  const sec = section(s);
  if (sec?.lines.includes(line)) return { after: s, added: false };
  if (sec) {
    return { after: s.slice(0, sec.a) + block([...sec.lines, line]) + s.slice(sec.b + HABITS.end.length), added: true };
  }
  const body = s.replace(/\s+$/, "");
  return { after: body ? `${body}\n\n${block([line])}\n` : `${block([line])}\n`, added: true };
}

/** The file's text without the line, and without the section once it is empty; undefined when the line is gone. */
export function withoutHabit(text: string, line: string): string | undefined {
  const sec = section(text);
  if (!sec?.lines.includes(line)) return undefined;
  const kept = sec.lines.filter((l) => l !== line);
  if (kept.length) return text.slice(0, sec.a) + block(kept) + text.slice(sec.b + HABITS.end.length);
  const before = text.slice(0, sec.a).replace(/\s+$/, "");
  const after = text.slice(sec.b + HABITS.end.length).trim();
  const rest = [before, after].filter(Boolean).join("\n\n");
  return rest ? `${rest}\n` : "";
}
