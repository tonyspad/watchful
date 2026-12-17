import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionDigest } from "../src/digest/index.js";
import { answerOffer, askSkill, listOffers, parkSkillIdeas } from "../src/offers/index.js";
import { earliestKept, keptSkills, skillLines, skillUse } from "../src/review/kept.js";
import { skillSuggestion } from "../src/review/suggest.js";
import { reviewInput } from "../src/review/input.js";
import type { SkillCandidate } from "../src/routines/index.js";
import type { TranscriptFile } from "../src/transcript/index.js";

const tmp = () => mkdtemp(join(tmpdir(), "wf-kept-"));
const T0 = new Date("2026-11-10T15:00:00Z");
const NOW = new Date("2026-11-17T15:00:00Z");

const SHIP = 'Commit and push the current work. Use when the user says things like "commit and push to Alex", "deploy the page", "push it live".';
const INGEST = 'Ingest position label exports into ground truth. Use when Alex says "run the autofix on these", "you know what to do".';

async function skillFile(root: string, name: string, description: string): Promise<string> {
  const dir = join(root, ".claude", "skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n`);
  return dir;
}

/** A session on a November day with the prompts typed in it and the skills it loaded. */
function session(dayOfNov: number, typed: string[], o: Partial<SessionDigest> = {}): SessionDigest {
  const at = `2026-11-${String(dayOfNov).padStart(2, "0")}T18:00:00.000Z`;
  return {
    sessionId: `s${dayOfNov}-${Math.random()}`, project: "storefront", cwd: "/p/storefront", start: at, end: at, models: [], peakContext: 0, compactions: 0,
    skills: {}, subagents: [], flags: [], lastCheck: "none", interactive: true, ...o,
    prompts: typed.map((text) => ({ kind: "typed", at, text, failedTools: {} })) as unknown as SessionDigest["prompts"],
  };
}

/** Three one-prompt transcripts from Nov 13: the fewest sessions a week review is written for. */
async function weekFiles(): Promise<TranscriptFile[]> {
  const dir = await tmp();
  const at = "2026-11-13T10:01:00.000Z";
  const base = { timestamp: at, cwd: "/nowhere/app", entrypoint: "cli" };
  return Promise.all(["w1", "w2", "w3"].map(async (sessionId) => {
    const path = join(dir, `${sessionId}.jsonl`);
    const records = [
      { type: "user", ...base, message: { role: "user", content: "fix the header" } },
      { type: "assistant", ...base, message: { id: `m-${sessionId}`, model: "claude-test", content: [], usage: { input_tokens: 1000, output_tokens: 10 } } },
    ];
    await writeFile(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return { path, projectSlug: "-nowhere-app", sessionId, isSubagent: false, mtimeMs: Date.parse(at) };
  }));
}

/** A skill the user asked for and said yes to, installed under `root`. */
async function kept(home: string, root: string, name: string, description: string, at = T0): Promise<void> {
  const dir = await skillFile(root, name, description);
  const o = await askSkill(home, "/p/storefront", "s1", `make ${name}`, at);
  await answerOffer(home, o.id, "yes", `${name} at ${dir}`, at);
}

describe("kept skills (ADR-0047)", () => {
  it("are the offers answered yes with a name and a path; a no, a later and an open ask are not", async () => {
    const home = await tmp();
    const user = await tmp();
    await kept(home, user, "ship", SHIP);
    const no = await askSkill(home, "/p/storefront", "s2", "another one", T0);
    await answerOffer(home, no.id, "no", undefined, T0);
    await askSkill(home, "/p/storefront", "s3", "still open", T0);
    const skills = await keptSkills(await listOffers(home), user);
    expect(skills.map((k) => [k.name, k.project])).toEqual([["ship", undefined]]);
    expect(skills[0].triggers.has("deploy")).toBe(true);
    expect(earliestKept(skills)).toBe(T0.getTime());
    expect(earliestKept([])).toBeUndefined();
  });

  it("counts loads since the yes, and a task skill in its project only", async () => {
    const home = await tmp();
    const user = await tmp();
    const proj = await tmp();
    await kept(home, proj, "position-labels-ingest", INGEST);
    const [k] = await keptSkills(await listOffers(home), user);
    expect(k.project).toBe(proj);
    const sessions = [
      session(9, ["go on"], { cwd: proj, skills: { "position-labels-ingest": 3 } }),
      session(11, ["go on"], { cwd: proj, skills: { "position-labels-ingest": 2 } }),
      session(12, ["go on"], { cwd: `${proj}/sub`, skills: { "storefront:position-labels-ingest": 1 } }),
      session(12, ["go on"], { cwd: proj }),
      session(12, ["go on"], { cwd: "/p/other", skills: { "position-labels-ingest": 1 } }),
    ];
    expect(skillUse(k, sessions)).toMatchObject({ sessions: 3, usedIn: 2, loads: 3, misses: [], missedIn: 0 });
    expect(skillLines([k], sessions, NOW)).toEqual([
      `Skill kept since Nov 10: position-labels-ingest (${proj.split("/").pop()} only). Loaded 3 times, in 2 of 3 sessions since.`,
    ]);
  });

  it("finds the prompts that asked for it where it never loaded, and quotes the latest in full", async () => {
    const home = await tmp();
    const user = await tmp();
    await kept(home, user, "ship", SHIP);
    const [k] = await keptSkills(await listOffers(home), user);
    const sessions = [
      session(11, ["deploy", "yes, commit it", "what does deploy mean for the pricing page and who sees it"]),
      session(12, ["commit and push"], { project: "watchful", cwd: "/p/watchful" }),
      session(12, ["push it live"], { skills: { ship: 1 } }),
      session(13, ["yes run it", "okay what next", "fix the page header"]),
      session(9, ["deploy"]),
    ];
    const u = skillUse(k, sessions);
    expect(u.misses.map((m) => m.text)).toEqual(["deploy", "yes, commit it", "commit and push"]);
    expect(u).toMatchObject({ sessions: 4, usedIn: 1, loads: 1, missedIn: 2 });
    expect(skillLines([k], sessions, NOW)).toEqual([
      "Skill kept since Nov 10: ship (every project). Loaded 1 time, in 1 of 4 sessions since.",
      '  3 prompts in 2 other sessions asked for it and it did not load. The latest (watchful, Nov 12): "commit and push"',
    ]);
  });

  it("a skill from an offer is also asked for by the prompt that starts its routine", async () => {
    const home = await tmp();
    const user = await tmp();
    const dir = await skillFile(user, "here-json-labels", "Takes a labels file.");
    const cand = {
      name: "here-json-labels", kind: "prompt", match: ["here", "labels", "dir:downloads", "ext:json"], sessions: 9, projects: ["storefront"],
      recent: { sessions: 3, projects: ["storefront"] }, examples: ["okay here are the labels ~/Downloads/a.json"],
    } as unknown as SkillCandidate;
    const [id] = await parkSkillIdeas(home, [cand], T0);
    await answerOffer(home, id, "yes", `here-json-labels at ${dir}/SKILL.md`, T0);
    const [k] = await keptSkills(await listOffers(home), user);
    const u = skillUse(k, [session(11, ["okay here are the labels ~/Downloads/b.json", "thanks, looks right to me now"])]);
    expect(u.misses.map((m) => m.text)).toEqual(["okay here are the labels ~/Downloads/b.json"]);
  });

  it("says how to remove a skill with no load in the 28 days read, and when its file is gone", async () => {
    const home = await tmp();
    const user = await tmp();
    await kept(home, user, "ship", SHIP, new Date("2026-10-01T15:00:00Z"));
    const [k] = await keptSkills(await listOffers(home), user);
    expect(skillLines([k], [session(11, ["fix the header"])], NOW)).toEqual([
      "Skill kept since Oct 1: ship (every project). Not loaded in any of 1 session in the last 28 days.",
      `  To remove it, delete ${join(user, ".claude", "skills", "ship")}.`,
    ]);
    const gone = { ...k, words: undefined };
    expect(skillLines([gone], [], NOW)[0]).toContain("Its file is gone from");
    expect(skillLines([], [session(11, ["deploy"])], NOW)).toEqual([]);
  });

  it("is in what the week review reads, among the data points", async () => {
    const home = await tmp();
    const user = await tmp();
    await kept(home, user, "ship", SHIP);
    const text = await reviewInput(home, "week", undefined, NOW, await weekFiles());
    expect(text).toContain("Data points for the report");
    expect(text).toContain("Skill kept since Nov 10: ship");
  });

  it("a kept skill whose file is gone is said in one week review, then not listed (ADR-0056 item 5)", async () => {
    const home = await tmp();
    const user = await tmp();
    await kept(home, user, "ship", SHIP);
    const dir = join(user, ".claude", "skills", "ship");
    await rm(dir, { recursive: true });
    const files = await weekFiles();
    const gone = "Its file is gone from";
    // A dry run (no session) marks nothing, so the next real review still says it.
    expect(await reviewInput(home, "week", undefined, NOW, files)).toContain(gone);
    const first = await reviewInput(home, "week", "w1", NOW, files);
    expect(first).toContain(`${gone} ${dir}, so Watchful has stopped counting it and will not list it again.`);
    expect(await reviewInput(home, "week", "w1", NOW, files)).not.toContain("Skill kept since Nov 10: ship");
    // The file is back: it is a kept skill again.
    await skillFile(user, "ship", SHIP);
    expect(await reviewInput(home, "week", "w1", NOW, files)).toMatch(/Skill kept since Nov 10: ship \(.+\)\. Not loaded/);
  });
});

describe("the week's skill suggestion (ADR-0053 item 5)", () => {
  const WEEK = Date.parse("2026-11-11T00:00:00Z");
  const LABELS = ["dir:downloads", "ext:json", "here", "json"];
  const cand: SkillCandidate = {
    name: "here-json-labels", kind: "prompt", description: "", occurrences: 27, sessions: 17, projects: ["storefront"], tokensPerRun: 0, tokensTotal: 0, usdTotal: 0,
    examples: ["oaky here are the labels /Users/me/Downloads/labels_position_2025_08_RED_ONE.json"], toolSequence: [], score: 1, evidence: [],
    recent: { sessions: 7, projects: ["storefront"] }, match: LABELS,
  };
  const paste = (kind: string) => `/Users/me/Downloads/${kind}_2026-11-12.json here are the files i did`;
  const suggest = async (home: string, user: string, week: SessionDigest[], now = NOW) => {
    const offers = await listOffers(home);
    const uses = (await keptSkills(offers, user)).map((k) => skillUse(k, week));
    return skillSuggestion(offers, uses, week, WEEK, now);
  };

  it("says there is none, with what was counted", async () => {
    expect(await suggest(await tmp(), await tmp(), [session(12, ["fix the header"])])).toBe(
      "Skill suggestion for this week: none. Counted over 1 session: no routine without a skill started in 2 or more sessions, and no kept skill was asked for 2 times without loading.",
    );
  });

  it("create: a routine with no skill that 2 sessions of the week started, minus the starts a skill handles", async () => {
    const home = await tmp();
    const proj = join(await tmp(), "storefront");
    await parkSkillIdeas(home, [cand], T0);
    const at = (day: number, kind: string) => session(day, [paste(kind)], { cwd: proj });
    const week = [at(12, "best_photo_HQ"), at(13, "labels_position"), at(14, "layout_review")];
    const line = await suggest(home, await tmp(), week);
    expect(line).toContain('(create): a skill for the routine "oaky here are the labels <file>". 3 prompts in 3 sessions started it this week');
    expect(line).toContain('The latest (storefront, Nov 14): "/Users/me/Downloads/layout_review_2026-11-12.json here are the files i did"');
    expect(line).toContain("/watchful:skill");
    // One session is not a routine of the week, and a start an installed skill handles is not counted.
    expect(await suggest(home, await tmp(), week.slice(0, 1))).toContain(": none.");
    await skillFile(proj, "position-labels-ingest", "Ingest labels_position exports.");
    expect(await suggest(home, await tmp(), week)).toContain("2 prompts in 2 sessions");
    await answerOffer(home, (await listOffers(home))[0].id, "no");
    expect(await suggest(home, await tmp(), week)).toContain(": none.");
  });

  it("then change: a kept skill 2 prompts of the week asked for and that did not load; then drop", async () => {
    const home = await tmp();
    const user = await tmp();
    await kept(home, user, "ship", SHIP);
    await parkSkillIdeas(home, [cand], T0);
    const asks = [session(13, ["deploy the page"]), session(14, ["commit and push to Alex"])];
    // A routine the week started in 2 sessions comes first.
    expect(await suggest(home, user, [session(12, [paste("a_check")]), session(13, [paste("b_check")]), ...asks])).toContain("(create)");
    const line = await suggest(home, user, [session(12, [paste("a_check")]), ...asks]);
    expect(line).toContain("(change): ship did not load for 2 prompts that asked for it this week.");
    expect(line).toContain('The latest (storefront, Nov 14): "commit and push to Alex"');
    expect(line).toContain(join(user, ".claude", "skills", "ship", "SKILL.md"));
    // One prompt is too little, and a miss from before the week is last week's news.
    expect(await suggest(home, user, asks.slice(1))).toContain(": none.");
    const before = [session(9, ["deploy the page"]), session(10, ["commit and push to Alex"])];
    expect(await suggest(home, user, before)).toContain(": none.");
    const later = new Date("2026-12-20T15:00:00Z");
    expect(await suggest(home, user, [session(14, ["fix the header"])], later)).toContain(
      `(drop): ship was not loaded in any of 1 session in the last 28 days. To remove it, delete ${join(user, ".claude", "skills", "ship")}.`,
    );
  });
});
