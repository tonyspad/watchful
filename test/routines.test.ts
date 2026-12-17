import { describe, expect, it } from "vitest";
import { asksForWork, clusterPrompts, isNoise, matchExisting, type Occurrence, type SkillCandidate } from "../src/routines/index.js";

const cand = (name: string, examples: string[], extra: Partial<SkillCandidate> = {}): SkillCandidate => ({
  name, kind: "prompt", description: "", occurrences: 9, sessions: 9, projects: ["my-app"], tokensPerRun: 0, tokensTotal: 0,
  usdTotal: 0, examples, toolSequence: [], score: 81, evidence: examples.map((quote, i) => ({ sessionId: `s${i}`, quote })), ...extra,
});

describe("routines", () => {
  it("keeps requests for work and drops questions, waits, and pasted text", () => {
    expect(asksForWork(["commit and push to Alex", "push to alex branch", "commit this to alex branch"])).toBe(true);
    expect(asksForWork(["how we doing? any issues?", "How are we doing?", "how are we doing"])).toBe(false);
    expect(asksForWork(["ok let me know when i can merge", "ok let me know when the repeat finishes", "run it"])).toBe(false);
    expect(asksForWork(["Another Claude session sent a message: <agent-message from=\"a\">", "[Pasted text #2 +49 lines]", "fix it"])).toBe(false);
  });

  it("drops commands the user ran, harness text, error reports, and status questions", () => {
    expect(isNoise("!vercel --cwd /tmp/my-site deploy --prod --yes")).toBe(true);
    expect(isNoise('claude remote-control --name "Side Project"')).toBe(true);
    expect(isNoise("[Your previous response had no visible output. Please continue and produce a user-visible response.]")).toBe(true);
    expect(isNoise("commit and push to Alex branch please")).toBe(false);
    expect(asksForWork(["getting internal server error", "says internal server error", "says internal server error on that localhost:3002"])).toBe(false);
    expect(asksForWork(["estimated time to complete", "estimated time to completion", "estimated time to complete?"])).toBe(false);
  });

  it("merges phrasings of one ask into a family named for its largest phrasing, and not on one shared word", () => {
    let n = 0;
    const ask = (text: string, times: number): Occurrence[] =>
      Array.from({ length: times }, () => ({ sessionId: `s${n++}`, project: "my-app", text, tokens: 0, usd: 0, toolSeq: [] }));
    const occ = [
      ...ask("test this locally please", 6),
      ...ask("relaunch the dev server so i can test locally", 4),
      ...ask("just restart the dev server for me", 3),
      ...ask("great, now update the claude.md file", 3),
      ...ask("great, commit and push to the alex branch", 3),
      ...ask("write a short note about the release", 3),
    ];
    const fams = clusterPrompts(occ);
    const test = fams.find((f) => f.examples.some((e) => e.includes("locally")))!;
    // "restart the dev server" shares no word with "test locally"; it joins through the relaunch phrasing.
    expect(test.occurrences).toBe(13);
    expect(test.name).toBe(fams.find((f) => f.occurrences === 13)!.name);
    expect(test.examples.some((e) => e.includes("restart"))).toBe(true);
    // "great" alone does not glue updating claude.md to committing.
    expect(fams.filter((f) => f.occurrences === 3).length).toBeGreaterThanOrEqual(2);
  });

  it("finds the installed skill whose description lists the user's phrasing, even when the names share no word", () => {
    const ship = { name: "ship", path: "/s", description: 'Commit and push the current work. Push to the Alex branch. Use when the user says "commit and push to Alex", "push it, merge to main".' };
    expect(matchExisting(cand("main-push-alex", ["commit and push to Alex", "push to alex branch", "commit this to alex branch"]), [ship])).toBe("ship");
    expect(matchExisting(cand("locally-test-let", ["Can i test here locally", "I want to test locally"]), [ship])).toBeUndefined();
  });
});
