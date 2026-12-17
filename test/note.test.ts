import { describe, expect, it } from "vitest";
import { weekStats } from "../src/digest/week.js";
import { handoffMessage } from "../src/hook/handoff.js";
import { fitMessage } from "../src/hook/modelfit.js";
import { sweepMessage } from "../src/hook/sweep.js";
import { offerMessage } from "../src/offers/index.js";
import type { Offer } from "../src/offers/store.js";
import { weeklyNote } from "../src/review/offer.js";
import { NEXT, note, NOTE_LINES, NOTE_REPORT_LINES, NOTE_WIDTH } from "../src/util/note.js";

const at = "2026-12-01T10:00:00.000Z";
const base = { id: "o1", approvedAt: at, parkedAt: at, status: "parked", shown: [], text: "t", why: "w" };
const offer = (extra: object) => ({ ...base, ...extra }) as unknown as Offer;
const shown = (n: number) => Array.from({ length: n }, () => ({ at, sessionId: "s", reason: "r" }));
const skill = { sessions: 4, recentSessions: 2, scope: "user", example: "commit and push the work to the Alex branch now" };
const session = { lastContext: 412_000 } as Parameters<typeof handoffMessage>[0];
const review = (mode: string) => offer({ review: true, mode, why: "the user's last week review was 14 days ago." });
const empty = weekStats({ since: at, sessions: [], leftOut: { notInteractive: 0, nothingTyped: 0 } }, new Date(at));
const week = {
  ...empty,
  sessions: 34,
  heavy: 22,
  atOnce: 9,
  tokens: 100,
  projects: [
    { name: "workshop", sessions: 30, tokens: 85, heavy: 20 },
    { name: "watchful", sessions: 4, tokens: 15, heavy: 2 },
  ],
  models: [
    { model: "claude-fable-5-2", sessions: 20, calls: 9, tokens: 70 },
    { model: "claude-opus-5-5", sessions: 14, calls: 9, tokens: 30 },
  ],
};

/** Every note a hook shows the user at a prompt or a session start, but the first-run list and the resume note. */
const NOTES: Record<string, string> = {
  handoff: handoffMessage(session, 38_000),
  "model fit": fitMessage({ ...session, model: "claude-fable-5-2", effort: "xhigh", fit: { cost: 12.84, cheaper: 2.57 } } as Parameters<typeof fitMessage>[0]),
  "model fit, effort unknown": fitMessage({ ...session, model: "claude-opus-5-5", fit: { cost: 0.84, cheaper: 0.17 } } as Parameters<typeof fitMessage>[0]),
  sweep: sweepMessage(3, "/Users/me/.watchful", "/Users/me"),
  "skill offer": offerMessage(offer({ skill })),
  "skill offer, last showing": offerMessage(offer({ skill, shown: shown(3) })),
  "parked change": offerMessage(offer({})),
  "connector offer": offerMessage(
    offer({ connectors: { names: Array(8).fill("Google Calendar"), calls: { Gmail: 2, "Claude Docs": 1 }, sessions: 122, total: 133 } }),
  ),
  "week, ask": weeklyNote(review("ask"), undefined, "w").message,
  "week, off": weeklyNote(review("off"), undefined, "w").message,
  "week, always": weeklyNote(review("always"), undefined, "w").message,
};
const REPORTS: Record<string, string> = {
  "week with numbers, ask": weeklyNote(review("ask"), week, "w").message,
  "week with numbers, always": weeklyNote(review("always"), week, "w").message,
};

describe("the layout of a note (ADR-0060 item 1)", () => {
  it("is a headline and indented labeled lines", () => {
    expect(note("this happened.", ["Why", "a reason"], [NEXT, "do this."])).toBe(
      "Watchful: this happened.\n  Why: a reason\n  Next: do this.",
    );
  });

  it.each(Object.entries({ ...NOTES, ...REPORTS }))("%s: headline first, short lines, one Next at most", (name, text) => {
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^Watchful: [a-z].*\.$/);
    expect(lines.length).toBeLessThanOrEqual(name in REPORTS ? NOTE_REPORT_LINES : NOTE_LINES);
    for (const l of lines.slice(1)) expect(l).toMatch(/^ {2}[A-Z][a-z ]+: \S/);
    for (const l of lines) expect(l.length, l).toBeLessThanOrEqual(NOTE_WIDTH);
    const next = lines.filter((l) => l.startsWith(`  ${NEXT}: `));
    expect(next.length).toBe(name === "sweep" ? 0 : 1);
    expect(text).not.toMatch(/[—–]/);
  });

  it("the last showing of a skill offer says it is a yes or no (ADR-0060 item 5)", () => {
    expect(NOTES["skill offer"]).toContain("Next: Claude offers to build one after this reply.");
    expect(NOTES["skill offer, last showing"]).toContain("Next: Claude asks once more after this reply: yes or no.");
  });
});
