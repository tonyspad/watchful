import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReport } from "../src/review/report.js";
import { loadReviews, openReview, saveReports } from "../src/review/store.js";
import { historyLines, markReview, ruleFile, undoRule } from "../src/review/marks.js";

const tmp = () => mkdtemp(join(tmpdir(), "wf-reviews-"));

const SESSION = `Watchful review: this session (9 prompts, 62 tool calls)

You were after: a parser for saved reviews, with tests.

Quality: met. Claude's work: "187 of 187 pass" after 43 tool calls.
Verified: partly. The tests ran, but the closing says the live run was
  not seen: 0 of 1 live runs.
Efficiency: missed. How much Claude was holding in mind passed 217k.
Clarity: met. Your prompt "go" started one job: 1 prompt, no second try.
Confidence: does not apply.

Habit to try: say "write a handoff" when a job is done.

One rule for Claude: add "Show 5 real examples before a build." to CLAUDE.md. To add it: /watchful:mark yes

To mark this review: /watchful:mark <your words>`;

const WEEK = `\`\`\`
Watchful review: the week since 2026-11-09 (38 sessions, 2 scored in full)

storefront, Nov 12, "read roadmap memory" (5e6f7a8b). After: a plan to reach 100%. Quality partly, Verified does not apply, Efficiency missed,
  Clarity partly, Confidence met. The plan was built twice: 59k output tokens.
watchful, Nov 14, "go" (b9c0d1e2). After: ship the digest. Quality met, Verified met, Efficiency met, Clarity met, Confidence not enough to tell. One job in 4 minutes at 69k.

Across the 2 scored: Quality 1 met, 1 partly, 0 missed

Habit to try: None. Keep doing this.

One rule for Claude: Already in your rules: "offer a handoff past 200k"
\`\`\`

Note to Claude: show the review above to the user as written.`;

const OLD = `Watchful review: this session (2 prompts, 34 tool calls)

1. "go" did the whole job in one step: 26 tool calls in 4 minutes.
2. "yes commit" came after 4h 26m away, into a session holding 126k.

Habit to try: say "go, and commit when the check passes."

One change I can make: add "Never trim \\"his\\" words." to /p/app/CLAUDE.md. Say yes and Claude adds it.`;

const SESSION_NOW = `Watchful review: this session (9 prompts, 62 tool calls)

You were after: a parser for saved reviews, with tests.

Habit to try: say "write a handoff" when a job is done.
Number to watch for the habit: sessions past 200k

What to fix
- Claude's work: the closing says "it has not run live": 0 of 1 live runs.

Scores: Quality met, Verified partly, Efficiency missed,
  Clarity met, Confidence does not apply.

One rule for Claude: None this time.

To mark this review: /watchful:mark <your words>`;

const WEEK_NOW = `Watchful review: the week since 2026-11-09 (38 sessions, 2 scored in full)

Habit to try: say "write a handoff" before a long break.
Number to watch for the habit: sessions that compacted

storefront, Nov 12, "read roadmap memory" (5e6f7a8b). After: a plan to reach 100%. The plan was built twice: 59k output tokens.
watchful, Nov 14, "go" (b9c0d1e2). After: ship the digest. One job in 4 minutes at 69k.

Weakest across the 2 scored: Efficiency (1 met, 0 partly, 1 missed). This covers 2 of 38 sessions.

Behind the misses
- A plan built twice: 1 session.

One rule for Claude: None this time.`;

const WEEK_PARTS = `Watchful review: the week since 2026-11-13 (69 sessions, 5 scored in full)

What you're doing well
- The ship skill loaded in 19 of 30 sessions since you kept it.

What could be improved
- New jobs added to sessions already holding a lot: 3 sessions.

Recommendations
- Habit to try: type "handoff first, then I'll clear." 3 sessions took a new job past 280k. Watchful counts: sessions past 200k
- One rule for Claude: add "Before committing, check every file the commit names is tracked." to /p/storefront/CLAUDE.md. To add it: /watchful:mark yes. Watchful counts: sessions that ended on a failed check
- Last week's habit: "write the handoff". Habit to try was 19 of 59, now 6 of 22. Keep, change or drop?
- Tweak: add "push" to the ship skill's trigger words. 2 asks missed.

Scored in full: 5 of 69 sessions.`;

describe("parseReport", () => {
  it("reads the five scores from one line, and a week whose entries carry no levels", () => {
    const r = parseReport(SESSION_NOW);
    expect(r).toMatchObject({ format: "scorecard", scope: "session", habitNumber: "past200k" });
    expect(r.scores.map((s) => `${s.scorer}=${s.level}`)).toEqual(["quality=met", "verified=partly", "efficiency=missed", "clarity=met", "confidence=none"]);
    const w = parseReport(WEEK_NOW);
    expect(w).toMatchObject({ format: "scorecard", scope: "week", scores: [], habitNumber: "compacted" });
    expect(w.outcomes).toEqual({ "5e6f7a8b": "a plan to reach 100%. The plan was built twice: 59k output tokens.", b9c0d1e2: "ship the digest. One job in 4 minutes at 69k." });
  });

  it("reads a session scorecard: outcome, five scores with wrapped lines, habit and rule", () => {
    const r = parseReport(SESSION);
    expect(r).toMatchObject({ format: "scorecard", scope: "session", outcome: "a parser for saved reviews, with tests." });
    expect(r.scores.map((s) => `${s.scorer}=${s.level}`)).toEqual(["quality=met", "verified=partly", "efficiency=missed", "clarity=met", "confidence=none"]);
    expect(r.scores[1].why).toBe("The tests ran, but the closing says the live run was not seen: 0 of 1 live runs.");
    expect(r.habit).toBe('say "write a handoff" when a job is done.');
    expect(r.rule).toEqual({ text: "Show 5 real examples before a build.", file: "CLAUDE.md" });
  });

  it("reads a week: five scores per session by short id, fences and the note to Claude removed", () => {
    const r = parseReport(WEEK);
    expect(r).toMatchObject({ format: "scorecard", scope: "week", habit: "None. Keep doing this." });
    expect(r.text).not.toMatch(/```|Note to Claude/);
    expect(r.scores).toHaveLength(10);
    expect(r.scores[2]).toEqual({ session: "5e6f7a8b", name: 'storefront, Nov 12, "read roadmap memory" (5e6f7a8b)', scorer: "efficiency", level: "missed", why: "The plan was built twice: 59k output tokens." });
    expect(r.scores[9]).toMatchObject({ session: "b9c0d1e2", scorer: "confidence", level: "none" });
    expect(r.outcomes).toEqual({ "5e6f7a8b": "a plan to reach 100%", b9c0d1e2: "ship the digest" });
    expect(r.rule).toBeUndefined();
    expect(r.ruleNote).toContain("Already in your rules");
  });

  it("reads a week written in three parts: habit and rule bullets with their numbers (ADR-0049)", () => {
    const r = parseReport(WEEK_PARTS);
    expect(r).toMatchObject({
      format: "scorecard", scope: "week", scores: [],
      habit: 'type "handoff first, then I\'ll clear." 3 sessions took a new job past 280k',
      habitNumber: "past200k",
      rule: { text: "Before committing, check every file the commit names is tracked.", file: "/p/storefront/CLAUDE.md" },
      ruleNumber: "failing",
    });
  });

  it("reads the older findings layout for its habit and rule, and flags anything else as unparsed", () => {
    const old = parseReport(OLD);
    expect(old).toMatchObject({ format: "findings", scores: [], rule: { text: 'Never trim \\"his\\" words.', file: "/p/app/CLAUDE.md" } });
    const odd = parseReport("I could not read the digest.");
    expect(odd).toMatchObject({ format: "unparsed", text: "I could not read the digest.", scores: [] });
  });
});

/** A projects dir holding session `sid` and one reviewer transcript under it. */
async function reviewerRun(projects: string, sid: string, agent: string, at: string, report: string, done = true): Promise<void> {
  const sub = join(projects, "-p-app", sid, "subagents");
  await mkdir(sub, { recursive: true });
  await writeFile(join(projects, "-p-app", `${sid}.jsonl`), "");
  await writeFile(join(sub, `agent-${agent}.meta.json`), JSON.stringify({ agentType: "watchful:reviewer" }));
  await writeFile(join(sub, "agent-other.meta.json"), JSON.stringify({ agentType: "Explore" }));
  const last = done ? [{ type: "text", text: report }] : [{ type: "text", text: "Reading." }, { type: "tool_use", id: "t1" }];
  const recs = [
    { type: "user", timestamp: at, cwd: "/p/app", message: { content: "Review this.\n\nScope: this session\n\nThe user asked: was it slow" } },
    { type: "assistant", timestamp: at, message: { content: last } },
  ];
  await writeFile(join(sub, `agent-${agent}.jsonl`), recs.map((r) => JSON.stringify(r)).join("\n"));
}

describe("saveReports", () => {
  it("joins a report to the review that asked for it, once, and leaves a running reviewer alone", async () => {
    const [home, projects] = [await tmp(), await tmp()];
    const asked = await openReview(home, { at: "2026-11-15T20:00:00.000Z", sessionId: "s1", scope: "session", asked: "", numbers: { peakContext: 217_000 } });
    await reviewerRun(projects, "s1", "a1", "2026-11-15T20:00:02.000Z", SESSION, false);
    expect(await saveReports(home, [], projects, new Date("2026-11-15T20:01:00.000Z"))).toEqual([]);
    await reviewerRun(projects, "s1", "a1", "2026-11-15T20:00:02.000Z", SESSION);
    const gained = await saveReports(home, [], projects, new Date("2026-11-15T20:01:00.000Z"));
    expect(gained.map((r) => r.id)).toEqual([asked.id]);
    expect(gained[0]).toMatchObject({ agentId: "a1", cwd: "/p/app", numbers: { peakContext: 217_000 }, report: { format: "scorecard" } });
    expect(await saveReports(home, ["s1"], projects)).toEqual([]);
    expect(await loadReviews(home)).toHaveLength(1);
  });

  it("gives a report nobody asked for through Watchful a record of its own, with the words typed", async () => {
    const [home, projects] = [await tmp(), await tmp()];
    await reviewerRun(projects, "s2", "a2", "2026-11-14T00:58:00.000Z", OLD);
    const [r] = await saveReports(home, ["s2"], projects);
    expect(r).toMatchObject({ sessionId: "s2", scope: "session", asked: "was it slow", report: { format: "findings" } });
    expect(r.id).toMatch(/^2026-11-1[34]-1$/);
    expect(await saveReports(home, [], projects)).toEqual([]);
  });
});

describe("markReview", () => {
  async function saved(report: string, cwd?: string) {
    const home = await tmp();
    const r = await openReview(home, { at: "2026-11-15T20:00:00.000Z", sessionId: "s1", cwd, scope: parseReport(report).scope, asked: "", agentId: "a1", report: parseReport(report) });
    return { home, r };
  }

  it("saves marks per score, adds the rule on a yes, and undo takes it out", async () => {
    const cwd = await tmp();
    await writeFile(join(cwd, "CLAUDE.md"), "# App\n");
    const { home, r } = await saved(SESSION, cwd);
    const out = await markReview(home, {
      said: "quality was partly, the rest right, yes add it",
      scores: [
        { scorer: "quality", mark: "disagree", level: "partly", why: "the parser missed week entries" },
        { scorer: "verified", mark: "agree" },
        { scorer: "efficiency", mark: "agree" },
        { scorer: "clarity", mark: "unsure" },
      ],
      rule: "yes",
    }, "s1", "/nowhere");
    expect(out).toContain(`Saved on review ${r.id}: 2 agree, 1 disagree, 1 not sure on the scores you named.`);
    expect(out).toContain(`To take it out: /watchful:undo ${r.id}`);
    expect(out).not.toContain("You called");
    expect(await readFile(join(cwd, "CLAUDE.md"), "utf8")).toContain("- Show 5 real examples before a build.");
    expect(await markReview(home, { rule: "yes" }, "s1")).toContain("already in");
    expect(await undoRule(home, r.id)).toContain("has its old text back");
    expect(await readFile(join(cwd, "CLAUDE.md"), "utf8")).toBe("# App\n");
    expect(await undoRule(home, r.id)).toBe("There is nothing to undo.");
    expect(await undoRule(home, "t0123")).toBeUndefined();
  });

  it("saves one verdict on the whole review, keeps it when later words give none, and counts the ones called right", async () => {
    const { home, r } = await saved(WEEK_NOW);
    const out = await markReview(home, { said: "evaluation feels right", overall: "right" });
    expect(out).toBe(`Saved on review ${r.id}: you called it right.\nYou called 1 of 1 marked review right.`);
    expect(await markReview(home, { said: "one more thing" })).toContain(`Saved on review ${r.id}: your words.`);
    expect((await loadReviews(home))[0].marks).toMatchObject({ overall: "right", said: "evaluation feels right\none more thing", scores: [] });
    const other = await openReview(home, { at: "2026-11-16T10:00:00.000Z", sessionId: "s2", scope: "session", asked: "", agentId: "a2", report: parseReport(SESSION_NOW) });
    const second = await markReview(home, { review: other.id, said: "it missed the failed push", overall: "partly" });
    expect(second).toContain("you called it partly right.\nYou called 1 of 2 marked reviews right.");
    expect(await markReview(home, { overall: "fine" as never })).toContain('Nothing was saved: "fine" is not a verdict (right, partly, wrong).');
    const history = (await historyLines(home, "session")).join("\n");
    expect(history).toContain('- 2026-11-16, a session review: the user called it partly right: "it missed the failed push"');
  });

  it("saves nothing when a mark fits no score, and writes only to a CLAUDE.md", async () => {
    const { home } = await saved(WEEK);
    expect(await markReview(home, { scores: [{ scorer: "quality", mark: "agree" }] })).toContain('no quality score for session ""');
    expect(await markReview(home, { scores: [{ session: "b9c0d1e2", scorer: "speed" as never, mark: "agree" }] })).toContain("is not a scorer");
    expect((await loadReviews(home))[0].marks).toBeUndefined();
    expect(await markReview(home, { scores: [{ session: "b9c0d1e2", scorer: "quality", mark: "agree" }], answers: { best: "the digest one" } })).toContain("1 agree");
    expect(await markReview(home, { rule: "yes" })).toContain("This review offered no rule, so none was added.");
    expect(await markReview(home, { said: "also", scores: [{ session: "b9c0d1e2", scorer: "quality", mark: "disagree" }, { session: "5e6f7a8b", scorer: "clarity", mark: "agree" }] })).toContain("1 agree, 1 disagree");
    expect((await loadReviews(home))[0].marks).toMatchObject({ said: "also", answers: { best: "the digest one" }, scores: [{ scorer: "quality", mark: "disagree" }, { scorer: "clarity", mark: "agree" }] });
    const other = await saved(SESSION.replace("to CLAUDE.md.", "to ~/.claude/settings.json.md."));
    expect(await markReview(other.home, { rule: "yes" })).toContain("only writes to a CLAUDE.md");
    expect(await markReview(await tmp(), { said: "hi" })).toContain("no saved review to mark yet");
  });
});

describe("where an approved rule may be written", () => {
  it("allows ~/.claude, the folder the review ran in, and a git repo below the home folder", async () => {
    const userHome = await tmp();
    const repo = join(userHome, "code", "shop");
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, "web"), { recursive: true });
    const cwd = join(userHome, "notes");
    expect(ruleFile("~/.claude/CLAUDE.md", cwd, userHome)).toBe(join(userHome, ".claude", "CLAUDE.md"));
    expect(ruleFile("CLAUDE.md", cwd, userHome)).toBe(join(cwd, "CLAUDE.md"));
    expect(ruleFile(join(repo, "CLAUDE.md"), cwd, userHome)).toBe(join(repo, "CLAUDE.md"));
    expect(ruleFile(join(repo, "web", "CLAUDE.local.md"), cwd, userHome)).toBe(join(repo, "web", "CLAUDE.local.md"));
  });

  it("refuses a CLAUDE.md anywhere else, however the report spells the path", async () => {
    const userHome = await tmp();
    const cwd = join(userHome, "notes");
    expect(ruleFile("/tmp/x/CLAUDE.md", cwd, userHome)).toBeUndefined();
    expect(ruleFile("/etc/CLAUDE.md", cwd, userHome)).toBeUndefined();
    expect(ruleFile("../../outside/CLAUDE.md", cwd, userHome)).toBeUndefined();
    expect(ruleFile(join(userHome, "Documents", "CLAUDE.md"), cwd, userHome)).toBeUndefined();
    expect(ruleFile("~/.claude/settings.json", cwd, userHome)).toBeUndefined();
    expect(ruleFile("CLAUDE.md", undefined, userHome)).toBeUndefined();
    // A git repo outside the home folder is not one of the user's projects.
    const elsewhere = await tmp();
    await mkdir(join(elsewhere, ".git"), { recursive: true });
    expect(ruleFile(join(elsewhere, "CLAUDE.md"), cwd, userHome)).toBeUndefined();
  });
});

describe("historyLines", () => {
  it("with nothing saved, gives only the closing lines, and a week gets its one question", async () => {
    const home = await tmp();
    expect(await historyLines(home, "session")).toEqual([expect.stringMatching(/^End the report with these lines, exactly as written\. Copy all 2; write no closing line of your own:\nTo mark this review: \/watchful:mark /)]);
    expect((await historyLines(home, "week"))[0]).toContain("Your turn: right, partly right, or wrong? Anything it missed?\nTo mark this review:");
  });

  it("carries disagreements, every offered rule with its status, and last week's words and verdict", async () => {
    const home = await tmp();
    const week = await openReview(home, { at: "2026-11-08T10:00:00.000Z", sessionId: "s0", scope: "week", asked: "the launch plan took three tries", agentId: "a0", report: parseReport(WEEK) });
    await markReview(home, { review: week.id, said: "mostly right", overall: "partly", scores: [{ session: "5e6f7a8b", scorer: "quality", mark: "disagree", level: "missed", why: "the plan never stated the target" }, { session: "b9c0d1e2", scorer: "quality", mark: "agree" }], answers: { worst: "the launch plan" } });
    const one = await openReview(home, { at: "2026-11-15T20:00:00.000Z", sessionId: "s1", scope: "session", asked: "", agentId: "a1", report: parseReport(SESSION) });
    await markReview(home, { review: one.id, rule: "no" }, undefined, undefined, new Date("2026-11-15T20:05:00.000Z"));
    const text = (await historyLines(home, "week")).join("\n\n");
    expect(text).toContain('- 2026-11-08, Quality for storefront, Nov 12, "read roadmap memory" (5e6f7a8b): you wrote "partly. The plan was built twice: 59k output tokens.". The user: missed: the plan never stated the target');
    expect(text).toContain('- "Show 5 real examples before a build." (CLAUDE.md): refused 2026-11-15');
    expect(text).toContain('About the last week review (2026-11-08) the user asked "the launch plan took three tries"; said "mostly right"; worst session: the launch plan. They called it partly right.');
    expect(text).not.toContain("Where we agreed so far");
    expect(await historyLines(home, "session")).not.toContain(expect.stringContaining("About the last week"));
  });
});
