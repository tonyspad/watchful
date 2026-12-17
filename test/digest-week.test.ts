import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptDigest, SessionDigest, WeekDigest } from "../src/digest/index.js";
import { atOnce, compareLines, noteNumbers, readWeekStats, saveWeekStats, weekStats } from "../src/digest/week.js";
import { reviewScope } from "../src/review/input.js";

const SINCE = "2026-12-01T00:00:00.000Z";
const at = (day: number, hour: number, min = 0) => new Date(Date.UTC(2026, 11, day, hour, min)).toISOString();

/** A session with one prompt per `[start, minutes worked]`, and its use of each model as `[calls, read, written]`. */
function session(id: string, project: string, prompts: [string, number][], use: Record<string, [number, number, number]>, peak = 50_000): SessionDigest {
  return {
    sessionId: id, project, models: Object.keys(use), peakContext: peak, compactions: 0, skills: {}, subagents: [], flags: [],
    lastCheck: "none", interactive: true,
    modelUse: Object.fromEntries(Object.entries(use).map(([m, [calls, read, written]]) => [m, { calls, read, written }])),
    prompts: prompts.map(([start, minutes]) => ({ kind: "typed", at: start, seconds: minutes * 60 }) as PromptDigest),
  };
}

const week = (sessions: SessionDigest[], previous?: SessionDigest[]): WeekDigest => ({ since: SINCE, sessions, leftOut: { notInteractive: 0, nothingTyped: 0 }, previous });

describe("a week compared across projects, sessions and models (ADR-0058 items 3 to 5)", () => {
  const a = session("a", "shop", [[at(2, 10), 20]], { "claude-opus-5-5": [10, 900_000, 100_000] }, 250_000);
  const b = session("b", "shop", [[at(2, 10, 30), 10]], { "claude-fable-5-2-20261101": [5, 400_000, 100_000] });
  const c = session("c", "blog", [[at(3, 9), 5]], { "claude-opus-5-5": [2, 450_000, 50_000] });

  it("per-project and per-model tokens each add up to the week's total", () => {
    const st = weekStats(week([a, b, c]));
    expect(st.tokens).toBe(2_000_000);
    expect(st.projects.reduce((n, p) => n + p.tokens, 0)).toBe(st.tokens);
    expect(st.models.reduce((n, m) => n + m.tokens, 0)).toBe(st.tokens);
    expect(st.projects.map((p) => [p.name, p.sessions, p.heavy])).toEqual([["shop", 2, 1], ["blog", 1, 0]]);
  });

  it("counts sessions open at once: within 30 minutes of each other's work, inside the week", () => {
    // a is open 10:00 to 10:50 and b from 10:30, so 2 at once on one day; c is alone the next day.
    expect(atOnce([a, b, c], SINCE)).toEqual({ most: 2, days: 1 });
    // One closes at the instant the next opens: not at once.
    const d = session("d", "x", [[at(2, 10, 50), 1]], {});
    expect(atOnce([a, d], SINCE)).toEqual({ most: 1, days: 0 });
    // Work from before the week does not count.
    const old = session("old", "x", [["2026-11-20T10:00:00.000Z", 20], [at(2, 10, 5), 1]], {});
    expect(atOnce([old, session("old2", "x", [["2026-11-20T10:05:00.000Z", 20]], {})], SINCE)).toEqual({ most: 1, days: 0 });
  });

  it("gives the reviewer at most 12 lines, with the week before per model and no advice", () => {
    const before = session("p", "shop", [["2026-11-27T10:00:00.000Z", 5]], { "claude-opus-5-5": [1, 700_000, 0] });
    const lines = compareLines(weekStats(week([a, b, c], [before])));
    expect(lines).toEqual([
      "Per project (tokens are what Claude read and wrote):",
      "- shop: 2 sessions, 1.5M tokens (75%), 1 past 200k",
      "- blog: 1 session, 500k tokens (25%), 0 past 200k",
      "Open at once: up to 2 sessions at the same time; 2 or more on 1 day.",
      "Per model (counts only; which model to use is the user's call):",
      "- opus-5-5: 2 sessions, 12 calls, 1.5M tokens (75%); the week before: 700k",
      "- fable-5-2: 1 session, 5 calls, 500k tokens (25%); the week before: 0",
    ]);
    const many = Array.from({ length: 9 }, (_, i) => session(`s${i}`, `p${i}`, [[at(2, 8 + i), 1]], { m: [1, 1000 * (i + 1), 0] }));
    expect(compareLines(weekStats(week(many))).length).toBeLessThanOrEqual(12);
  });

  it("the weekly note says the week in a line on sessions and a line on tokens", () => {
    expect(noteNumbers(weekStats(week([a, b, c])))).toEqual([
      ["Sessions", "3 in 2 projects; 1 passed 200k tokens; up to 2 open at once."],
      ["Tokens", "shop used 75%; by model: opus-5-5 75%, fable-5-2 25%."],
    ]);
    expect(noteNumbers(weekStats(week([c])))).toEqual([["Sessions", "1 in 1 project."]]);
  });

  it("saved counts older than 2 days are not read", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-week-"));
    expect(await readWeekStats(home)).toBeUndefined();
    await saveWeekStats(home, weekStats(week([a]), new Date("2026-12-07T10:00:00Z")));
    expect((await readWeekStats(home, new Date("2026-12-08T10:00:00Z")))?.sessions).toBe(1);
    expect(await readWeekStats(home, new Date("2026-12-10T10:00:00Z"))).toBeUndefined();
  });
});

describe("what was typed after the review command (ADR-0058 item 6)", () => {
  it("short right after week asks for the short review; anywhere else it is the user's question", () => {
    expect(reviewScope("week short")).toEqual({ kind: "week", focus: "", short: true });
    expect(reviewScope("week short why so many compactions")).toEqual({ kind: "week", focus: "why so many compactions", short: true });
    expect(reviewScope("week keep it short")).toEqual({ kind: "week", focus: "keep it short" });
    expect(reviewScope("week ")).toEqual({ kind: "week", focus: "" });
  });
});
