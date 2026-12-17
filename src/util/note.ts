/**
 * The layout of every note a hook shows the user (ADR-0060 item 1): a headline that says what happened, then
 * short labeled lines, the last of them "Next" when there is something to do.
 */

/** One labeled line under the headline: the label, then what it says. */
export type NoteLine = [label: string, text: string];

/** The most lines a note has, headline included. The weekly note is a report and may run to `NOTE_REPORT_LINES`. */
export const NOTE_LINES = 3;
export const NOTE_REPORT_LINES = 5;

/** The width a note's own words stay under, so a line does not wrap in a 100-column terminal. */
export const NOTE_WIDTH = 100;

/** The label of the line that says what to do. A note has at most one. */
export const NEXT = "Next";

/** A note: "Watchful: <headline>" and one indented "Label: text" line per entry. */
export const note = (headline: string, ...lines: NoteLine[]): string =>
  [`Watchful: ${headline}`, ...lines.map(([label, text]) => `  ${label}: ${text}`)].join("\n");

/** 62k, 3.7M. */
export const kTokens = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`;
