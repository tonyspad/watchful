import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverTranscripts, parseTranscript } from "../src/transcript/index.js";

const fixture = join(__dirname, "fixtures", "session.jsonl");

describe("parseTranscript", () => {
  it("streams records and reports bad lines without throwing", async () => {
    let bad = 0;
    const types: string[] = [];
    for await (const rec of parseTranscript(fixture, { onBadLine: () => bad++ })) types.push(rec.type);
    expect(types).toEqual(["user", "assistant", "user", "assistant", "user", "attachment"]);
    expect(bad).toBe(1);
  });

  it("supports starting from a byte offset (tail mode)", async () => {
    const all: string[] = [];
    for await (const rec of parseTranscript(fixture)) all.push(rec.uuid ?? "");
    // Skip the first line entirely by starting past it.
    const firstLineLen = (await import("node:fs/promises").then((m) => m.readFile(fixture, "utf8")))
      .split("\n")[0].length + 1;
    const rest: string[] = [];
    for await (const rec of parseTranscript(fixture, { fromByte: firstLineLen })) rest.push(rec.uuid ?? "");
    expect(rest).toEqual(all.slice(1));
  });
});

describe("discoverTranscripts", () => {
  it("finds main and subagent files under a projects root", async () => {
    const root = await mkdtemp(join(tmpdir(), "watchful-test-"));
    const proj = join(root, "-Users-x-projects-p");
    await mkdir(join(proj, "s1", "subagents"), { recursive: true });
    await copyFile(fixture, join(proj, "s1.jsonl"));
    await copyFile(fixture, join(proj, "s1", "subagents", "agent-abc.jsonl"));
    const found = await discoverTranscripts(root);
    expect(found.map((f) => [f.sessionId, f.isSubagent]).sort()).toEqual([
      ["s1", false],
      ["s1", true],
    ]);
  });
});

const split = join(__dirname, "fixtures", "split-message.jsonl");
const splitFile = { path: split, projectSlug: "p", sessionId: "s2", isSubagent: false, mtimeMs: 0 };

describe("split assistant records (one API message stored as several records)", () => {
  it("buildSession keeps every record as a turn but attributes usage once per message", async () => {
    const { buildSession, outputTokens, contextTokens } = await import("../src/model/session.js");
    const sess = await buildSession(splitFile);
    expect(sess.turns).toHaveLength(4);
    expect(sess.toolCalls.map((c) => c.name)).toEqual(["Bash"]);
    expect(sess.turns.reduce((a, t) => a + outputTokens(t), 0)).toBe(110);
    expect(sess.turns.reduce((a, t) => a + contextTokens(t), 0)).toBe(2 + 1000 + 50 + 1 + 1100 + 5);
  });
});

describe("discoverTranscripts temp exclusion", () => {
  it("skips eval sandboxes and temp-dir sessions", async () => {
    const root = await mkdtemp(join(tmpdir(), "watchful-test-"));
    const slugs = [
      "-Users-x-projects-p",
      "-private-var-folders-nl-abc-T-watchful-eval-ship-cUgQAU",
      "-private-tmp-claude-501-scratchpad-spike-t2-work",
      "-var-folders-nl-abc-T-watchful-run-slot-0-work",
    ];
    for (const s of slugs) {
      await mkdir(join(root, s), { recursive: true });
      await copyFile(fixture, join(root, s, "s1.jsonl"));
    }
    const found = await discoverTranscripts(root);
    expect(found.map((f) => f.projectSlug)).toEqual(["-Users-x-projects-p"]);
    const all = await discoverTranscripts(root, { includeTemp: true });
    expect(all).toHaveLength(4);
  });
});
