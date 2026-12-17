import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoReview, reviewInput, reviewScope, sample } from "../src/review/input.js";
import { loadReviews } from "../src/review/store.js";
import type { SessionDigest } from "../src/digest/index.js";
import type { TranscriptFile } from "../src/transcript/index.js";

const at = (minute: number) => `2026-11-13T10:${String(minute).padStart(2, "0")}:00.000Z`;
const base = (minute: number) => ({ timestamp: at(minute), cwd: "/nowhere/app", entrypoint: "cli" });
const typed = (minute: number, text: string) => ({ type: "user", ...base(minute), message: { role: "user", content: text } });
const reply = (minute: number, id: string, context: number) => ({
  type: "assistant",
  ...base(minute),
  message: { id, model: "claude-test", content: [], usage: { input_tokens: context, output_tokens: 10 } },
});

const tmp = () => mkdtemp(join(tmpdir(), "wf-review-"));

/** A one-prompt session whose context reached `context`. */
async function session(dir: string, sessionId: string, text: string, context: number): Promise<TranscriptFile> {
  const path = join(dir, `${sessionId}.jsonl`);
  const records = [typed(1, text), reply(2, `m-${sessionId}`, context)];
  await writeFile(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return { path, projectSlug: "-nowhere-app", sessionId, isSubagent: false, mtimeMs: Date.parse(at(59)) };
}

describe("reviewScope", () => {
  it("reads the week, a session id, or neither, and keeps the rest as the user's question", () => {
    expect(reviewScope("")).toEqual({ kind: "session", focus: "" });
    expect(reviewScope("\n")).toEqual({ kind: "session", focus: "" });
    expect(reviewScope("week")).toEqual({ kind: "week", focus: "" });
    expect(reviewScope("Week why so many compactions?")).toEqual({ kind: "week", focus: "why so many compactions?" });
    expect(reviewScope("0a1b2c3d was the plan too big")).toEqual({ kind: "session", id: "0a1b2c3d", focus: "was the plan too big" });
    expect(reviewScope("c0ffee12-0000-4000-8000-123456789abc")).toMatchObject({ kind: "session", id: "c0ffee12-0000-4000-8000-123456789abc" });
    // Ordinary words made of hex letters stay words.
    expect(reviewScope("did I add a bad cafe")).toEqual({ kind: "session", focus: "did I add a bad cafe" });
  });
});

describe("reviewInput", () => {
  it("gives the session the command ran in, or the one named, with the user's question last", async () => {
    const dir = await tmp();
    const files = [await session(dir, "aaaaaa-1", "fix the login bug", 50_000), await session(dir, "bbbbbb-2", "ship it", 60_000)];
    const mine = await reviewInput(await tmp(), "am I looping?", "aaaaaa-1", new Date(at(59)), files);
    expect(mine).toMatch(/^Scope: this session, still in progress\n/);
    expect(mine).toContain('"fix the login bug"');
    expect(mine).toMatch(/\n\nThe user asked: am I looping\?\n\nEnd the report with these lines, exactly as written\. Copy all \d; write no closing line of your own:\n/);
    const named = await reviewInput(await tmp(), "bbbbbb", "aaaaaa-1", new Date(at(59)), files);
    expect(named).toMatch(/^Scope: session bbbbbb\n/);
    expect(named).toContain('"ship it"');
    expect(named).not.toContain("The user asked");
  });

  it("says so when there is no session to review or the id fits none", async () => {
    const home = await tmp();
    await expect(reviewInput(home, "", undefined, new Date(at(59)), [])).rejects.toThrow("No session to review");
    await expect(reviewInput(home, "abcdef12", "x", new Date(at(59)), [])).rejects.toThrow('No session starts with "abcdef12".');
  });

  it("for a week, adds sessions in full: the largest context and the rest at random, each with why", async () => {
    const dir = await tmp();
    const sizes: [string, number][] = [["s-small", 20_000], ["s-big", 300_000], ["s-mid", 150_000], ["s-large", 250_000]];
    const files = await Promise.all(sizes.map(([id, n]) => session(dir, id, `prompt in ${id}`, n)));
    const text = await reviewInput(await tmp(), "week", "s-small", new Date(at(59)), files, () => 0);
    expect(text).toMatch(/^Scope: the week since 2026-11-07\n/);
    expect(text).toContain("4 sessions in 1 project");
    expect(text).toContain("4 of the 4 sessions in full, to score:");
    expect(text).toContain("s-big (the largest context)");
    expect(text.match(/picked at random/g)).toHaveLength(3);
    expect(text.match(/^Watchful digest: one session in full/gm)).toHaveLength(4);
  });

  it("a week with under 3 sessions says there is not enough yet, and saves no review (ADR-0056 item 3)", async () => {
    const home = await tmp();
    const dir = await tmp();
    await expect(reviewInput(home, "week", "s1", new Date(at(59)), [])).rejects.toThrow(NoReview);
    const two = [await session(dir, "s1", "fix the login bug", 50_000), await session(dir, "s2", "ship it", 60_000)];
    const said = await reviewInput(home, "week", "s1", new Date(at(59)), two).catch((e: Error) => e.message);
    expect(said).toContain("A week review needs 3 sessions you typed in, and there are 2 since 2026-11-07.");
    expect(said).toContain("Next: keep working with Claude, then type /watchful:week again in a few days.");
    expect(said).toContain("/watchful:review inside it");
    expect(await loadReviews(home)).toEqual([]);
    const three = [...two, await session(dir, "s3", "add a test", 70_000)];
    expect(await reviewInput(home, "week", "s1", new Date(at(59)), three)).toMatch(/^Scope: the week since 2026-11-07\n/);
    expect(await loadReviews(home)).toHaveLength(1);
  });

  it("a session where nothing was asked of Claude has nothing to review", async () => {
    const dir = await tmp();
    const path = join(dir, "cccccc-3.jsonl");
    const own = "<command-name>/watchful:review</command-name>\n<command-message>watchful:review</command-message>\n<command-args></command-args>";
    await writeFile(path, [typed(1, own), reply(2, "m-c", 20_000)].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const files: TranscriptFile[] = [{ path, projectSlug: "-nowhere-app", sessionId: "cccccc-3", isSubagent: false, mtimeMs: Date.parse(at(59)) }];
    const said = await reviewInput(await tmp(), "", "cccccc-3", new Date(at(59)), files).catch((e: Error) => e.message);
    expect(said).toContain("Nothing has been asked of Claude in this session yet");
    expect(said).toContain("Next: work with Claude here first, then type /watchful:review.");
  });
});

describe("sample", () => {
  const digest = (id: string, peakContext: number) => ({ sessionId: id, start: id, peakContext }) as unknown as SessionDigest;

  it("takes the largest context, then 4 at random, with no repeats, oldest first", () => {
    const sessions = [digest("a", 10), digest("b", 20), digest("c", 900), digest("d", 30), digest("e", 40), digest("f", 50)];
    const picked = sample(sessions, () => 0.99);
    expect(picked.map((p) => `${p.d.sessionId}: ${p.why}`)).toEqual([
      "b: picked at random",
      "c: the largest context",
      "d: picked at random",
      "e: picked at random",
      "f: picked at random",
    ]);
  });

  it("takes every session when there are fewer than 5", () => {
    expect(sample([digest("a", 10), digest("b", 20)], () => 0).map((p) => p.d.sessionId)).toEqual(["a", "b"]);
  });
});
