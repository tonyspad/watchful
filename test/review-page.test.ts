import { describe, expect, it } from "vitest";
import { parseItem, reviewPage } from "../src/review/page.js";
import { renderReviewPage } from "../src/review/render.js";
import type { SavedReview } from "../src/review/store.js";

const TEXT = `Watchful review: the week since 2026-11-14 (68 sessions, 5 scored in full)

What you're doing well
- Results are proven: all 5 sessions I scored ended on a measurement, for example "Total spend was $37.53."

What could be improved
- Sessions grow very large: it went past 200k in 49 of 68 sessions (a1b2c3d4).

Recommendations
- Habit to try: give each job its own session. Watchful counts: sessions past 200k
- Last week's habit: "handoff first, then I'll clear." Keep, change or drop?
- Tweak: have the ship skill always commit with \`git commit -- <paths>\`.

Your turn: right, partly right, or wrong?`;

const review = { id: "2026-11-20-1", scope: "week", report: { text: TEXT } } as unknown as SavedReview;

describe("the review page (ADR-0050)", () => {
  it("cuts a bullet into kind, lead, figure and counts, keeping every word", () => {
    expect(parseItem("- Habit to try: give each job its own session. Watchful counts: sessions past 200k")).toEqual({
      kind: "Habit to try", body: "Give each job its own session.", counts: "sessions past 200k",
    });
    expect(parseItem("- Sessions grow: 49 of 68 went past 200k")).toEqual({ lead: "Sessions grow", body: "49 of 68 went past 200k", figure: { n: 49, of: 68 } });
  });

  it("splits the three parts, keeps the closing lines, and renders them all", () => {
    const page = reviewPage(review)!;
    expect(page.title).toBe("The week since 2026-11-14 (68 sessions, 5 scored in full)");
    expect(page.sections.map((s) => [s.kind, s.items.length])).toEqual([["good", 1], ["better", 1], ["todo", 3]]);
    expect(page.footer).toEqual(["Your turn: right, partly right, or wrong?"]);
    const html = renderReviewPage(page);
    expect(html).toContain("<title>Watchful Review 2026-11-20-1</title>");
    expect(html).toContain('<span class="chip ask">Your call</span>');
    expect(html).toContain("<code>git commit -- &lt;paths&gt;</code>");
    expect(html).toContain("(<code>a1b2c3d4</code>)");
    expect(html).not.toContain("<script");
  });

  it("gives no page before the report is saved", () => {
    expect(reviewPage({ id: "x", scope: "session" } as unknown as SavedReview)).toBeUndefined();
  });
});
