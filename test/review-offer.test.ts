import { beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHook } from "../src/hook/run.js";
import { answerOffer, DEADLINE_MS, listOffers, modeOf, readOffer, renderOffers, REVIEW_OFFER, takeOffer } from "../src/offers/index.js";
import { offerLine, outcomes, reviewMoment, setReview, weeklyNote } from "../src/review/offer.js";
import { weekStats } from "../src/digest/week.js";
import { openReview } from "../src/review/store.js";
import { DAY_MS } from "../src/util/time.js";

const T0 = new Date("2026-11-20T15:00:00Z");
const after = (days: number) => new Date(T0.getTime() + days * DAY_MS);

describe("the weekly note and the week review's setting (ADR-0051, ADR-0058)", () => {
  let home: string;
  const week = (at: Date) => openReview(home, { at: at.toISOString(), sessionId: "s0", scope: "week", asked: "" });
  /** One session's first prompt at `now`: the offer when it is due and this session is the one to show it. */
  const first = async (now: Date, session = "s1") => takeOffer(home, "/p/any", session, await reviewMoment(home, now), now);
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "wf-review-offer-"));
  });

  it("is due 7 days after the last week review, and never with no review and no first run", async () => {
    expect(await reviewMoment(home, T0)).toBeUndefined();
    expect(await listOffers(home)).toEqual([]);
    await week(T0);
    expect(await reviewMoment(home, after(6.9))).toBeUndefined();
    const o = await first(after(14));
    expect(o?.id).toBe(REVIEW_OFFER);
    const note = weeklyNote(o!, undefined, "/bin/watchful");
    expect(note.message).toContain("Watchful: your last week review was 14 days ago.");
    expect(note.message).toContain("/watchful:week (about 51k tokens) or /watchful:week short (about 34k tokens)");
    expect(note.message).toContain("\n  Next: for a review, /watchful:week");
    expect(note.message).toContain("\n  Or: every week without asking, /watchful:week always. Never, /watchful:week off.");
    expect(note.context).toContain("load the skill watchful:review with the argument: week");
    expect(note.context).toContain("/bin/watchful week off");
  });

  it("counts a new user's 7 days from Watchful's first run", async () => {
    await writeFile(join(home, "first-run.json"), JSON.stringify({ startedAt: T0.toISOString() }));
    expect(await reviewMoment(home, after(6))).toBeUndefined();
    const o = await first(after(7));
    expect(weeklyNote(o!, undefined, "w").message).toContain("Watchful: you have had Watchful for 7 days and have not run a week review.");
  });

  it("is shown once when sessions start together, then waits 7 days whatever the answer", async () => {
    await week(T0);
    const now = after(7);
    const moment = await reviewMoment(home, now);
    const got = await Promise.all(["s1", "s2", "s3"].map((s) => takeOffer(home, `/p/${s}`, s, moment, now)));
    expect(got.filter(Boolean).length).toBe(1);
    expect(await answerOffer(home, REVIEW_OFFER, "no")).toContain("Offered again in 7 days at the earliest");
    expect(await first(after(13.9))).toBeUndefined();
    expect(await first(after(14))).toBeDefined();
    expect(renderOffers(await listOffers(home))).toContain("when 7 days pass with no week review; shown 2026-11-27 and 2026-12-04");
  });

  it("turns off after 3 offers in a row with no week review, a no or silence alike; the numbers still show", async () => {
    await week(T0);
    expect(await first(after(7))).toBeDefined();
    await answerOffer(home, REVIEW_OFFER, "no");
    expect(await first(after(14))).toBeDefined();
    expect(await first(after(21))).toBeDefined();
    const fourth = await first(after(28));
    expect(modeOf(fourth)).toBe("off");
    expect(weeklyNote(fourth!, undefined, "w")).toEqual({
      message: "Watchful: your last week review was 28 days ago.\n  Next: for a review of the week, /watchful:week",
    });
    const o = await readOffer(home, REVIEW_OFFER);
    // The numbers-only showing is not an offer, so it is not counted as one.
    expect(outcomes(o!, [T0.getTime()])).toEqual(["declined", "not answered", "not answered"]);
    expect(renderOffers([o!])).toContain("off (stopped: 3 offers in a row with no week review after");
    // A review run by hand later does not start the offers again.
    await week(after(30));
    expect(modeOf(await first(after(60)))).toBe("off");
    expect(offerLine(await readOffer(home, REVIEW_OFFER), [T0.getTime()])[0]).toContain("The week review is now off.");
  });

  it("a week review within 7 days of a showing takes it up, and the count starts over", async () => {
    await week(T0);
    for (const d of [7, 14]) expect(await first(after(d))).toBeDefined();
    await week(after(14.1));
    // Due again 7 days after that review; two more misses make 2 in a row, not 3.
    for (const d of [21.1, 28.1, 35.1]) expect(await first(after(d)), String(d)).toBeDefined();
    const o = (await readOffer(home, REVIEW_OFFER))!;
    const weeks = [T0.getTime(), after(14.1).getTime()];
    expect(outcomes(o, weeks)).toEqual(["not answered", "taken up", "not answered", "not answered", "not answered"]);
    expect(offerLine(o, weeks)).toEqual([
      "Watchful offered the week review 5 times: 1 taken up (a week review ran within 7 days), 0 declined, 4 not answered.",
    ]);
    expect(offerLine(undefined, weeks)).toEqual([]);
    expect(modeOf(await first(after(42.1)))).toBe("off");
  });

  it("the hook offers it at a session's first prompt only, and not on a slash command", async () => {
    await week(new Date(Date.now() - DEADLINE_MS - 1000));
    const transcript = join(home, "s1.jsonl");
    await writeFile(transcript, "");
    const prompt = (text: string, path = transcript, session = "s1") =>
      runHook(JSON.stringify({ session_id: session, transcript_path: path, hook_event_name: "UserPromptSubmit", cwd: "/p/any", prompt: text }), home, "/bin/watchful");
    expect((await prompt("/watchful:review week")).context).toBeUndefined();
    const shown = await prompt("fix the build");
    expect(shown.message).toContain("/watchful:week (about 51k tokens)");
    expect(shown.context).toContain("/bin/watchful week off");
    expect((await prompt("and the tests")).context).toBeUndefined();
    // A session already under way is never interrupted, even when the offer is due.
    await writeFile(join(home, "offers", `${REVIEW_OFFER}.json`), JSON.stringify({ ...(await readOffer(home, REVIEW_OFFER)), shown: [] }));
    const busy = join(home, "s2.jsonl");
    await writeFile(busy, `${JSON.stringify({ type: "assistant", message: { content: [] } })}\n`);
    expect((await prompt("next task", busy, "s2")).message).toBeUndefined();
  });

  it("always has Claude run it weekly at the size chosen; off shows the numbers alone; a setting by hand clears a stop", async () => {
    await week(T0);
    expect(await setReview(home, "always", "short")).toBe("Saved: a short week review runs every week (about 34k tokens each). To stop: /watchful:week off");
    const empty = weekStats({ since: after(1).toISOString(), sessions: [], leftOut: { notInteractive: 0, nothingTyped: 0 } }, after(7));
    const stats = { ...empty, sessions: 4, projects: [{ name: "shop", sessions: 4, tokens: 10, heavy: 1 }], heavy: 1 };
    const run = weeklyNote((await first(after(7)))!, stats, "w");
    expect(run.message).toBe(
      "Watchful: your last 7 days.\n" +
        "  Sessions: 4 in 1 project; 1 passed 200k tokens.\n" +
        "  Next: Claude runs your weekly review after this reply (short, about 34k tokens).\n" +
        "  To stop: /watchful:week off",
    );
    expect(run.context).toContain("load the skill watchful:review with the argument: week short");
    expect(await setReview(home, "off")).toContain("Saved: the week review is off.");
    expect(weeklyNote((await first(after(14)))!, undefined, "w").context).toBeUndefined();
    expect((await readOffer(home, REVIEW_OFFER))!.shown.map((s) => s.numbersOnly)).toEqual([undefined, true]);
    await setReview(home, "ask");
    expect(weeklyNote((await first(after(21)))!, undefined, "w").context).toContain("Only if a later message of theirs answers it");
  });
});
