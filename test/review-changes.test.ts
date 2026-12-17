import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionDigest } from "../src/digest/index.js";
import { earliestNeeded, openingLines, saidIn, waiting, weekHabit } from "../src/review/changes.js";
import { historyLines, markReview } from "../src/review/marks.js";
import { parseReport } from "../src/review/report.js";
import { loadReviews, openReview, writeReview, type SavedReview } from "../src/review/store.js";

const tmp = () => mkdtemp(join(tmpdir(), "wf-changes-"));
const HOME = "/home/u";

const week = (habit: string, habitNumber: string, rule = "", ruleNumber = "") => `Watchful review: the week since 2026-11-03 (30 sessions, 1 scored in full)

Habit to try: ${habit}
Number to watch for the habit: ${habitNumber}

app, Nov 5, "go" (b9c0d1e2). After: ship it. Quality met, Verified met, Efficiency missed, Clarity met, Confidence met. 281k held.

One rule for Claude: ${rule ? `add "${rule}" to ${ruleNumber ? "~/.claude/CLAUDE.md" : "CLAUDE.md"}. To add it: /watchful:mark yes` : "None this time."}
${ruleNumber ? `Number to watch for the rule: ${ruleNumber}` : ""}`;

/** A session that started at noon UTC on a November day, with the fields the measures read. */
function session(dayOfNov: number, o: Partial<SessionDigest> & { typed?: string[] } = {}): SessionDigest {
  const at = `2026-11-${String(dayOfNov).padStart(2, "0")}T18:00:00.000Z`;
  const prompt = (text: string) => ({ kind: "typed", at, text, failedTools: {} });
  return {
    sessionId: `s${dayOfNov}-${Math.random()}`, project: "app", cwd: "/p/app", start: at, end: at, models: [], peakContext: 100_000, compactions: 0,
    skills: {}, subagents: [], flags: [], lastCheck: "none", interactive: true, ...o,
    prompts: (o.typed ?? ["go"]).map(prompt) as unknown as SessionDigest["prompts"],
  };
}

async function saved(home: string, at: string, text: string, extra: Partial<SavedReview> = {}): Promise<SavedReview> {
  const report = parseReport(text);
  return openReview(home, { at, sessionId: "s", cwd: "/p/app", scope: report.scope, asked: "", agentId: `a${at}`, report, ...extra });
}

describe("the number to watch", () => {
  it("is read for the habit and for the rule, and words that fit no measure are no number", () => {
    const r = parseReport(week('say "write a handoff, then clear" when a job is done.', "sessions past 200k", "Offer a handoff past 200k.", "Sessions that compacted."));
    expect(r).toMatchObject({ format: "scorecard", habitNumber: "past200k", ruleNumber: "compacted", rule: { text: "Offer a handoff past 200k." } });
    expect(r.habit).toBe('say "write a handoff, then clear" when a job is done.');
    const none = parseReport(week("ask which page changes.", "none", "Show prompts in full.", ""));
    expect(none.habitNumber).toBeUndefined();
    expect(none.ruleNumber).toBeUndefined();
  });
});

describe("openingLines", () => {
  const before = [3, 4, 5, 6].map((d) => session(d, { peakContext: d < 6 ? 250_000 : 90_000 }));

  it("shows last week's habit first, then each rule, with before and since, and says when there are too few", async () => {
    const home = await tmp();
    const text = week('say "write a handoff, then clear" when a job is done.', "sessions past 200k", "Offer a handoff past 200k.", "sessions that compacted");
    await saved(home, "2026-11-08T12:00:00.000Z", text, { decision: { at: "2026-11-08T13:00:00.000Z", status: "applied", byHand: true } });
    const since = [session(9, { peakContext: 250_000, compactions: 1, typed: ["Write a handoff and then I will clear"] }), session(10, { project: "site" })];
    const all = await loadReviews(home);
    expect(openingLines(all, [...before, ...since], HOME)).toEqual([
      'Last week\'s habit (Nov 8): say "write a handoff, then clear" when a job is done.',
      "  Its number: 3 of 4 sessions past 200k in the 7 days before, 1 of 2 since (app 1, site 1). Too few sessions since to tell yet.",
      "  Your words turned up in at least 1 of 2 sessions you typed in since.",
      "  Did you try it? Keep it, change it, or drop it?",
      'Rule in force since Nov 8: "Offer a handoff past 200k."',
      "  0 of 4 sessions that compacted in the 7 days before, 1 of 2 since (app 1, site 1). Too few sessions since to tell yet.",
      "Rules in force: 1. To drop one, say so in /watchful:mark.",
    ]);
    expect(earliestNeeded(all, HOME)).toBe(Date.parse("2026-11-01T12:00:00.000Z"));
    expect(waiting(all, HOME).map((t) => t.on)).toEqual(["habit", "rule"]);
  });

  it("drops the warning at 10 sessions, counts a project rule in its project only, and says when nothing is counted", async () => {
    const home = await tmp();
    const proj = await saved(home, "2026-11-08T12:00:00.000Z", week("None. Keep doing this.", "none", "Run the check first.", ""), {
      decision: { at: "2026-11-08T13:00:00.000Z", status: "applied", byHand: true },
    });
    proj.report!.ruleNumber = "failing";
    await writeReview(home, proj);
    await saved(home, "2026-11-08T14:00:00.000Z", week("ask which page changes.", "none"));
    const since = Array.from({ length: 10 }, (_, i) => session(9 + (i % 3), { lastCheck: i < 2 ? "failed" : "passed" }));
    const elsewhere = Array.from({ length: 4 }, () => session(9, { project: "site", cwd: "/p/site", lastCheck: "failed" }));
    const lines = openingLines(await loadReviews(home), [...before, ...since, ...elsewhere], HOME);
    expect(lines).toEqual([
      "Last week's habit (Nov 8): ask which page changes.",
      "  Its number: Nothing to count for this one.",
      "  Did you try it? Keep it, change it, or drop it?",
      'Rule in force since Nov 8, in app only: "Run the check first."',
      "  0 of 4 sessions that ended on a failed check in the 7 days before, 2 of 10 since (app 10).",
      "Rules in force: 1. To drop one, say so in /watchful:mark.",
    ]);
  });

  it("asks about the habit only: a rule with nothing to count is folded into the one line for all rules", async () => {
    const home = await tmp();
    await saved(home, "2026-11-08T12:00:00.000Z", week("None. Keep doing this.", "none", "Show the prompts in full.", "none"), {
      decision: { at: "2026-11-08T13:00:00.000Z", status: "applied", byHand: true },
    });
    const all = await loadReviews(home);
    expect(openingLines(all, before, HOME)).toEqual(["Rules in force: 1. To drop one, say so in /watchful:mark."]);
    expect(waiting(all, HOME).map((t) => t.on)).toEqual(["rule"]);
  });

  it("gives nothing when no review has a habit or a rule, and no habit when the last week said none", async () => {
    const home = await tmp();
    expect(openingLines([], [], HOME)).toEqual([]);
    await saved(home, "2026-11-08T12:00:00.000Z", week("None. Keep doing this.", "none"));
    expect(weekHabit(await loadReviews(home))).toBeUndefined();
    expect(saidIn({ review: {} as SavedReview, on: "habit", text: "slow down", at: "2026-11-08T12:00:00.000Z" }, before)).toBeUndefined();
  });

  it("says how many of the sessions typed in since had started before, so the two counts read as one (ADR-0056)", async () => {
    const home = await tmp();
    await saved(home, "2026-11-08T12:00:00.000Z", week('say "write a handoff, then clear" when a job is done.', "sessions past 200k"));
    // Started Nov 7, still typed in on Nov 9: in the words count, left out of the number.
    const carried = session(9, { start: "2026-11-07T18:00:00.000Z" });
    const lines = openingLines(await loadReviews(home), [carried, session(10)], HOME);
    expect(lines[1]).toContain("0 of 1 since (app 1).");
    expect(lines[2]).toBe("  Your words turned up in at least 0 of 2 sessions you typed in since (1 of them started before it, so the number above leaves them out).");
  });
});

describe("keep, change or drop", () => {
  it("takes an answer on last week's habit while marking this week's review, whose own habit is newer", async () => {
    const home = await tmp();
    const last = await saved(home, "2026-11-08T12:00:00.000Z", week('type "handoff first, then I\'ll clear."', "sessions past 200k"));
    const now = await saved(home, "2026-11-15T12:00:00.000Z", week("give each job its own session.", "sessions past 200k"));
    expect(waiting(await loadReviews(home), HOME, now).map((t) => t.review.id)).toEqual([last.id]);
    const out = await markReview(home, { review: now.id, said: "keep", verdicts: [{ review: last.id, on: "habit", answer: "keep" }] }, undefined, HOME);
    expect(out).toContain("Saved: you are keeping the habit.");
    expect((await loadReviews(home)).find((x) => x.id === last.id)?.verdicts).toMatchObject([{ on: "habit", answer: "keep" }]);
  });

  it("saves the answers, folds an answered rule into one line, and tells the next reviewer about a dropped habit", async () => {
    const home = await tmp();
    const text = week('say "write a handoff, then clear" when a job is done.', "sessions past 200k", "Offer a handoff past 200k.", "sessions past 200k");
    const r = await saved(home, "2026-11-08T12:00:00.000Z", text, { decision: { at: "2026-11-08T13:00:00.000Z", status: "applied", byHand: true } });
    const out = await markReview(home, {
      verdicts: [
        { review: r.id, on: "habit", answer: "drop", tried: true, why: "tried it twice, it slowed me down" },
        { review: r.id, on: "rule", answer: "keep" },
      ],
    }, undefined, HOME);
    expect(out).toContain("Saved: habit dropped. You tried it. It will not be offered again.");
    expect(out).toContain("Saved: the rule stays.");
    const all = await loadReviews(home);
    expect(all[0].verdicts).toMatchObject([{ on: "habit", answer: "drop", tried: true }, { on: "rule", answer: "keep" }]);
    expect(waiting(all, HOME)).toEqual([]);
    expect(openingLines(all, [], HOME).slice(-2)).toEqual(["  You said: drop.", "Rules in force: 1. You kept 1. To drop one, say so in /watchful:mark."]);
    const history = (await historyLines(home, "week")).join("\n");
    // The drop is stamped with today's date, so the month is not fixed.
    expect(history).toMatch(/dropped \d{4}-\d{2}-\d{2}/);
    expect(history).toContain('"tried it twice, it slowed me down"');
    expect(history).toContain("kept by the user");
  });

  it("a drop takes out a rule Watchful added, and names the line for one added by hand", async () => {
    const [home, cwd] = [await tmp(), await tmp()];
    await writeFile(join(cwd, "CLAUDE.md"), "# App\n");
    const r = await saved(home, "2026-11-08T12:00:00.000Z", week("None. Keep doing this.", "none", "Run the check first.", ""), { cwd });
    await markReview(home, { review: r.id, rule: "yes" }, undefined, HOME);
    expect(await readFile(join(cwd, "CLAUDE.md"), "utf8")).toContain("- Run the check first.");
    expect(await markReview(home, { verdicts: [{ review: r.id, on: "rule", answer: "drop" }] }, undefined, HOME)).toContain("has its old text back");
    expect(await readFile(join(cwd, "CLAUDE.md"), "utf8")).toBe("# App\n");
    expect(await markReview(home, { verdicts: [{ review: r.id, on: "rule", answer: "keep" }] }, undefined, HOME)).toContain("has no rule in force");

    const hand = await saved(home, "2026-11-09T12:00:00.000Z", week("None. Keep doing this.", "none", "Show prompts in full.", ""), {
      decision: { at: "2026-11-09T13:00:00.000Z", status: "applied", byHand: true },
    });
    const out = await markReview(home, { verdicts: [{ review: hand.id, on: "rule", answer: "drop" }] }, undefined, HOME);
    expect(out).toContain("delete it yourself from CLAUDE.md:\n  Show prompts in full.");
    expect(await markReview(home, { verdicts: [{ review: hand.id, on: "habit", answer: "keep" }] }, undefined, HOME)).toContain("did not give the habit");
    expect(await markReview(home, { verdicts: [{ review: hand.id, on: "rule", answer: "maybe" as never }] }, undefined, HOME)).toContain("is not an answer");
  });
});
