/**
 * A saved review as a page to skim (ADR-0050): the report's own text cut into sections and items, so the page shows
 * every word the reviewer wrote and adds none. Pure, no model. The HTML is in `render.ts`.
 */
import { capitalize } from "../util/text.js";
import type { SavedReview } from "./store.js";

/** Which of the three week parts a section is (ADR-0049 item 1); "plain" for anything else. */
type SectionKind = "good" | "better" | "todo" | "plain";

/** One bullet. `lead` is the clause before the first colon when it reads as a heading. */
export interface PageItem {
  /** A recommendation's kind (ADR-0049 item 3), such as "Habit to try" or "Tweak". */
  kind?: string;
  lead?: string;
  body: string;
  /** The first "N of M" in the bullet, drawn as a bar on the could-be-improved cards. */
  figure?: { n: number; of: number };
  /** The "Watchful counts: <measure>" tail (ADR-0049 item 4), shown apart from the text. */
  counts?: string;
}

export interface PageSection {
  heading: string;
  kind: SectionKind;
  items: PageItem[];
  /** Lines in the section that are not bullets, kept in order. */
  notes: string[];
}

export interface ReviewPage {
  id: string;
  scope: SavedReview["scope"];
  /** The report's first line, split at its first colon: "Watchful review" and the rest. */
  eyebrow: string;
  title: string;
  /** Lines before the first section. */
  intro: string[];
  sections: PageSection[];
  /** Lines after the last section, such as "Your turn" and the /watchful:mark line. */
  footer: string[];
}

const KINDS = /^(Habit to try|One rule for Claude|Last week's habit|Skill|Tweak|Drop):\s*/;
const COUNTS = /\s*Watchful counts:\s*(.+)$/;
const LEAD_MAX = 80;
/** First letter up: a body reads as a sentence once its kind or lead is cut off. Case only, no word changes. */

function sectionKind(heading: string): SectionKind {
  if (/doing well/i.test(heading)) return "good";
  if (/improve|fix/i.test(heading)) return "better";
  if (/recommend/i.test(heading)) return "todo";
  return "plain";
}

/** One bullet's text cut into kind, lead, body, figure and counts. */
export function parseItem(raw: string): PageItem {
  let text = raw.replace(/^-\s+/, "").trim();
  const item: PageItem = { body: text };
  const counts = text.match(COUNTS);
  if (counts) {
    item.counts = counts[1].trim();
    text = text.slice(0, counts.index).trim();
  }
  const kind = text.match(KINDS);
  if (kind) {
    item.kind = kind[1];
    text = text.slice(kind[0].length);
  } else {
    const colon = text.indexOf(": ");
    if (colon > 0 && colon <= LEAD_MAX) {
      item.lead = text.slice(0, colon);
      text = text.slice(colon + 2);
    }
  }
  item.body = capitalize(text);
  const fig = text.match(/(\d[\d,]*) of (\d[\d,]*)/);
  if (fig) {
    const [n, of] = [fig[1], fig[2]].map((s) => Number(s.replace(/,/g, "")));
    if (of > 0 && n <= of) item.figure = { n, of };
  }
  return item;
}

/** True when the line opens a section: not a bullet, and the next non-empty line is one. */
function opensSection(lines: string[], i: number): boolean {
  if (!lines[i].trim() || lines[i].startsWith("- ")) return false;
  const next = lines.slice(i + 1).find((l) => l.trim());
  return Boolean(next?.startsWith("- "));
}

/** A line that is not a bullet: a section's note before its bullets, the intro before any section, else the footer. */
function placeLine(page: ReviewPage, current: PageSection | undefined, line: string): void {
  if (current && !current.items.length) current.notes.push(line);
  else if (page.sections.length) page.footer.push(line);
  else page.intro.push(line);
}

/** The review's report as a page. Undefined when the review has no report yet. */
export function reviewPage(r: SavedReview): ReviewPage | undefined {
  const text = r.report?.text;
  if (!text) return undefined;
  const lines = text.split("\n").map((l) => l.trimEnd());
  const first = lines.shift() ?? "";
  const colon = first.indexOf(": ");
  const page: ReviewPage = {
    id: r.id,
    scope: r.scope,
    eyebrow: colon > 0 ? first.slice(0, colon) : "Watchful review",
    title: capitalize(colon > 0 ? first.slice(colon + 2) : first),
    intro: [],
    sections: [],
    footer: [],
  };
  let current: PageSection | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (opensSection(lines, i)) {
      current = { heading: line.trim(), kind: sectionKind(line), items: [], notes: [] };
      page.sections.push(current);
    } else if (line.startsWith("- ") && current) {
      current.items.push(parseItem(line));
    } else if (line.trim()) {
      placeLine(page, current, line.trim());
    }
  }
  // The pointer to this page is for the terminal, not for the page itself.
  page.footer = page.footer.filter((l) => !l.startsWith("To read it as a page:"));
  return page;
}
