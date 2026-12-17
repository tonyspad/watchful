/**
 * Read a reviewer's report back into data, with no model (ADR-0041 item 4). Pure. The layout is the one
 * `plugin/agents/reviewer.md` sets: a session's five scores on one `Scores:` line, a week's entries without
 * levels (ADR-0043 item 2). The earlier layouts are still read: a line per score, levels inside each week
 * entry, and the three-findings report for its habit and rule. A report that fits none is kept whole and
 * flagged `unparsed`, never dropped.
 */

export const SCORERS = ["quality", "verified", "efficiency", "clarity", "confidence"] as const;
export type Scorer = (typeof SCORERS)[number];

/**
 * The numbers a habit or a rule can be followed by, each counted per session with no model. The reviewer names
 * one in these words; the week review then shows it before and since.
 */
export const MEASURES = {
  past200k: "sessions past 200k",
  compacted: "sessions that compacted",
  failing: "sessions that ended on a failed check",
  planBack: "sessions with a plan sent back",
  prompts: "typed prompts per session",
} as const;
export type Measure = keyof typeof MEASURES;

/** `none` is "does not apply" or "not enough to tell". */
export type Level = "met" | "partly" | "missed" | "none";

interface Score {
  /** Week only: the short id of the session scored, and the name the report gave it. */
  session?: string;
  name?: string;
  scorer: Scorer;
  level: Level;
  /** The reviewer's reason. For a week, the one note on the session's entry. */
  why: string;
}

export interface ParsedReport {
  format: "scorecard" | "findings" | "unparsed";
  scope: "session" | "week";
  /** The report as the user saw it, without code fences or the note to Claude. */
  text: string;
  /** The outcome named for a session. A week names one per session, kept in `outcomes`. */
  outcome?: string;
  outcomes?: Record<string, string>;
  scores: Score[];
  habit?: string;
  /** The number named to follow the habit by, and the rule by. Missing when none was named. */
  habitNumber?: Measure;
  rule?: { text: string; file: string };
  ruleNumber?: Measure;
  /** The rule line when it offers nothing, such as "Already in your rules: ...". */
  ruleNote?: string;
}

const LEVEL = "(met|partly|missed|does not apply|not enough to tell)";
const SESSION_SCORE = new RegExp(`^(Quality|Verified|Efficiency|Clarity|Confidence): ${LEVEL}\\b[.:,]?\\s*(.*)$`, "i");
const WEEK_ENTRY = new RegExp(
  `^(.*?\\(([0-9a-f]{6,8})\\))[.:]? After: (.+?)\\.? Quality ${LEVEL}, Verified ${LEVEL}, Efficiency ${LEVEL},` +
    ` Clarity ${LEVEL}, Confidence ${LEVEL}\\.?\\s*(.*)$`,
  "i",
);
const SCORES_LINE = /^Scores: (.+)$/i;
const ONE_SCORE = new RegExp(`(Quality|Verified|Efficiency|Clarity|Confidence) ${LEVEL}`, "gi");
const PLAIN_ENTRY = /^.*?\(([0-9a-f]{6,8})\)[.:]? After: (.+)$/i;
const RULE = /add "(.+)" to `?((?:~|\.|\/)?[^\s`"]*\.md)`?/;
const FIELD = /^(?:- )?(You were after|Habit to try|One rule for Claude|One change I can make): ?(.*)$/;
const NUMBER = /^Number to watch for the (habit|rule): ?(.*)$/i;
/** A week's habit or rule bullet ends with its number (ADR-0049): "... Watchful counts: sessions past 200k". */
const COUNTS = /\.?\s*Watchful counts: (.*)$/i;
/** The three parts of a week review written for a person (ADR-0049). */
const PARTS = /^What you're doing well$[\s\S]*^What could be improved$[\s\S]*^Recommendations$/m;

/** The measure a "Number to watch" line names, or undefined for "none" and for words that fit none. */
function measure(words: string): Measure | undefined {
  const w = words.toLowerCase();
  return (Object.keys(MEASURES) as Measure[]).find((m) => w.includes(MEASURES[m]));
}

function level(word: string): Level {
  const w = word.toLowerCase();
  return w === "met" || w === "partly" || w === "missed" ? w : "none";
}

/** The report alone: from its first line to the note the older reviewer left for Claude, fences removed. */
function clean(raw: string): string {
  const lines = raw.split("\n").filter((l) => !/^\s*```/.test(l));
  const start = lines.findIndex((l) => l.startsWith("Watchful review:"));
  const end = lines.findIndex((l) => /^`?Note to Claude:/.test(l));
  return lines.slice(Math.max(start, 0), end < 0 ? undefined : end).join("\n").trim();
}

/** The report's lines, with a wrapped line (indented, as the layout shows it) joined to the one it continues. */
function logicalLines(text: string): string[] {
  const out: string[] = [];
  let open = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) open = false;
    else if (open && /^\s/.test(line)) out[out.length - 1] += ` ${line.trim()}`;
    else {
      out.push(line.trim());
      open = true;
    }
  }
  return out;
}

function weekScores(m: RegExpExecArray): Score[] {
  const [, name, session, , ...rest] = m;
  const why = rest[SCORERS.length] ?? "";
  return SCORERS.map((scorer, i) => ({ session, name, scorer, level: level(rest[i]), why }));
}

/** The five scores of a session written on one line: "Scores: Quality met, Verified partly, ...". */
function lineScores(list: string): Score[] {
  return [...list.matchAll(ONE_SCORE)].map((m) => ({
    scorer: m[1].toLowerCase() as Scorer,
    level: level(m[2]),
    why: "",
  }));
}

function readRule(line: string, out: ParsedReport): void {
  const m = RULE.exec(line);
  if (m) out.rule = { text: m[1].trim(), file: m[2].replace(/\.$/, "") };
  else out.ruleNote = line;
}

/** What a reviewer's last message says, as data. */
export function parseReport(raw: string): ParsedReport {
  const text = clean(raw);
  const scope = /^Watchful review: the week\b/.test(text) ? "week" : "session";
  const out: ParsedReport = { format: "unparsed", scope, text, scores: [] };
  for (const line of logicalLines(text)) {
    const score = SESSION_SCORE.exec(line);
    const entry = WEEK_ENTRY.exec(line);
    const plain = PLAIN_ENTRY.exec(line);
    const list = SCORES_LINE.exec(line);
    const field = FIELD.exec(line);
    const number = NUMBER.exec(line);
    if (number?.[1].toLowerCase() === "habit") out.habitNumber = measure(number[2]);
    else if (number) out.ruleNumber = measure(number[2]);
    else if (score)
      out.scores.push({ scorer: score[1].toLowerCase() as Scorer, level: level(score[2]), why: score[3] });
    else if (list) out.scores.push(...lineScores(list[1]));
    else if (entry) {
      out.scores.push(...weekScores(entry));
      out.outcomes = { ...out.outcomes, [entry[2]]: entry[3] };
    } else if (plain) out.outcomes = { ...out.outcomes, [plain[1]]: plain[2] };
    else if (field?.[1] === "You were after") out.outcome = field[2];
    else if (field) {
      const counts = COUNTS.exec(field[2]);
      const value = counts ? field[2].slice(0, counts.index) : field[2];
      if (field[1] === "Habit to try") {
        out.habit = value;
        if (counts) out.habitNumber = measure(counts[1]);
      } else {
        readRule(value, out);
        if (counts && out.rule) out.ruleNumber = measure(counts[1]);
      }
    }
  }
  if (!text.startsWith("Watchful review:")) return out;
  if (out.scores.length) out.format = "scorecard";
  else if (out.habit && PARTS.test(text)) out.format = "scorecard";
  else if (out.habit && /^1\. /m.test(text)) out.format = "findings";
  else if (out.habit && out.outcomes) out.format = "scorecard";
  return out;
}
