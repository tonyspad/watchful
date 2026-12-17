import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestFile, digestSession, digestWeek, type PromptDigest, type SessionDigest } from "../src/digest/index.js";
import { estimateTokens, renderFullSession, renderSession, renderWeek } from "../src/digest/render.js";
import { checkFailure, isCheck } from "../src/digest/signals.js";
import type { TranscriptFile } from "../src/transcript/index.js";

const at = (minute: number) => `2026-11-13T10:${String(minute).padStart(2, "0")}:00.000Z`;
const base = (minute: number, entrypoint = "cli") => ({ timestamp: at(minute), cwd: "/nowhere/app", entrypoint });

const typed = (minute: number, text: string, extra: object = {}) => ({
  type: "user",
  ...base(minute),
  ...extra,
  message: { role: "user", content: text },
});

/** One record of an API message. `context` is its prompt size; records of one message repeat `id` and usage. */
function reply(minute: number, id: string, context: number, output: number, tools: [string, string, object?][] = []) {
  const content = tools.map(([toolId, name, input]) => ({ type: "tool_use", id: toolId, name, input: input ?? {} }));
  const usage = { input_tokens: 1, cache_read_input_tokens: context - 1, output_tokens: output };
  return { type: "assistant", ...base(minute), message: { id, model: "claude-test", content, usage } };
}

const result = (minute: number, toolId: string, isError = false) => ({
  type: "user",
  ...base(minute),
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, is_error: isError, content: "x" }] },
});

async function transcript(dir: string, sessionId: string, records: object[], isSubagent = false): Promise<TranscriptFile> {
  const path = join(dir, `${sessionId}.jsonl`);
  await writeFile(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return { path, projectSlug: "-nowhere-app", sessionId, isSubagent, mtimeMs: Date.parse(at(59)) };
}

const tmp = (name: string) => mkdtemp(join(tmpdir(), `wf-digest-${name}-`));

const RECORDS = [
  typed(0, "<command-name>/model</command-name>\n<command-args></command-args>"),
  typed(0, "<local-command-stdout>Set model</local-command-stdout>"),
  typed(1, "fix the login bug"),
  reply(1, "m1", 50_000, 100, [["t1", "Bash"]]),
  reply(1, "m1", 50_000, 100, [["t2", "Read"]]),
  result(2, "t1", true),
  result(2, "t2"),
  reply(3, "m2", 60_000, 400),
  typed(4, "Base directory for this skill: /x/skills/ship", { isMeta: true }),
  typed(5, "<command-name>/ship</command-name>\n<command-args>to main</command-args>"),
  reply(6, "m3", 70_000, 50, [["t3", "Skill", { skill: "handoff" }]]),
  result(6, "t3"),
  { type: "system", subtype: "compact_boundary", ...base(7), compactMetadata: { preTokens: 219_018 } },
  typed(7, "This session is being continued from a previous conversation", { isCompactSummary: true }),
  typed(8, "[Request interrupted by user]"),
  typed(20, "<task-notification><task-id>b1</task-id></task-notification>"),
  reply(21, "m4", 30_000, 10),
  typed(22, "<task-notification><task-id>b2</task-id></task-notification>"),
];

describe("digestFile", () => {
  it("splits a session into what the user typed, slash commands, and events nobody typed", async () => {
    const d = await digestFile(await transcript(await tmp("split"), "s1", RECORDS));
    expect(d.prompts.map((p) => [p.kind, p.text, Boolean(p.local)])).toEqual([
      ["command", "/model", true],
      ["typed", "fix the login bug", false],
      ["command", "/ship to main", false],
      ["event", "(a background task finished)", false],
    ]);
    expect(d.skills).toEqual({ handoff: 1, ship: 1 });
    expect(d.project).toBe("app");
    expect(d.interactive).toBe(true);
  });

  it("counts a message split over several records once, and ties each failure to its prompt", async () => {
    const d = await digestFile(await transcript(await tmp("usage"), "s1", RECORDS));
    const fix = d.prompts[1];
    expect(fix).toMatchObject({ calls: 2, failed: 1, tools: { Bash: 1, Read: 1 }, failedTools: { Bash: 1 } });
    expect(fix).toMatchObject({ modelCalls: 2, outputTokens: 500, contextStart: 50_000, contextEnd: 60_000, seconds: 120 });
    expect(d.peakContext).toBe(70_000);
  });

  it("records the compaction and the interrupt on the prompt they happened in", async () => {
    const d = await digestFile(await transcript(await tmp("compact"), "s1", RECORDS));
    expect(d.compactions).toBe(1);
    expect(d.prompts[2]).toMatchObject({ compactedAt: 219_018, interrupted: true });
    expect(d.prompts[3].idleSeconds).toBe(14 * 60);
  });

  it("adds what each subagent cost from its own transcript", async () => {
    const dir = await tmp("sub");
    const sub = await transcript(dir, "agent-a1", [reply(2, "x1", 90_000, 700, [["u1", "Grep"], ["u2", "Read"]])], true);
    await writeFile(join(dir, "agent-a1.meta.json"), JSON.stringify({ agentType: "Explore" }));
    const d = await digestFile(await transcript(dir, "s1", RECORDS), [sub]);
    expect(d.subagents).toEqual([{ type: "Explore", calls: 2, outputTokens: 700, peakContext: 90_000 }]);
  });
});

describe("digestSession", () => {
  it("finds a session by the start of its id, adds its flags, and says when the id fits none or several", async () => {
    const home = await tmp("home");
    const dir = await tmp("one");
    await mkdir(join(home, "audit"), { recursive: true });
    const flag = { kind: "flag", ts: at(3), sessionId: "abc-1", tripwire: "failure-loop", summary: "Bash failed 3 times" };
    await writeFile(join(home, "audit", "2026-11-13.jsonl"), `${JSON.stringify(flag)}\n`);
    const files = [await transcript(dir, "abc-1", RECORDS), await transcript(dir, "abd-2", RECORDS)];
    const d = await digestSession(home, "abc", files);
    expect(d.flags).toEqual([{ tripwire: "failure-loop", summary: "Bash failed 3 times" }]);
    await expect(digestSession(home, "zzz", files)).rejects.toThrow('No session starts with "zzz".');
    await expect(digestSession(home, "ab", files)).rejects.toThrow("2 sessions start with");
  });
});

describe("digestWeek", () => {
  it("keeps sessions the user typed in and counts the ones it leaves out", async () => {
    const home = await tmp("home");
    const dir = await tmp("week");
    const sdk = [{ ...typed(1, "summarize"), entrypoint: "sdk-cli" }, { ...reply(2, "k1", 10, 1), entrypoint: "sdk-cli" }];
    const files = [
      await transcript(dir, "kept", RECORDS),
      await transcript(dir, "sdk", sdk),
      await transcript(dir, "silent", [typed(1, "<command-name>/clear</command-name>")]),
      { ...(await transcript(dir, "old", RECORDS)), mtimeMs: Date.parse("2026-11-01T00:00:00Z") },
    ];
    const w = await digestWeek(home, "2026-11-13T00:00:00.000Z", files);
    expect(w.sessions.map((s) => s.sessionId)).toEqual(["kept"]);
    expect(w.leftOut).toEqual({ notInteractive: 1, nothingTyped: 1 });
  });
});

function prompt(n: number, over: Partial<PromptDigest> = {}): PromptDigest {
  const text = `prompt ${n} ${"word ".repeat(80)}`;
  return {
    kind: "typed",
    at: at(n % 60),
    text,
    chars: text.length,
    calls: n,
    failed: 0,
    tools: { Bash: n },
    failedTools: {},
    modelCalls: 1,
    outputTokens: 1_000,
    contextStart: 10_000,
    contextEnd: 20_000,
    seconds: 60,
    idleSeconds: 0,
    interrupted: false,
    closing: "",
    checks: 0,
    checksFailed: 0,
    endedFailing: false,
    commits: 0,
    pushes: 0,
    plans: 0,
    questions: 0,
    ...over,
  };
}

function session(id: string, prompts: number): SessionDigest {
  return {
    sessionId: id,
    project: "app",
    start: at(0),
    end: at(59),
    models: ["claude-test"],
    prompts: Array.from({ length: prompts }, (_, i) => prompt(i + 1)),
    peakContext: 250_000,
    compactions: 1,
    skills: { ship: 2 },
    subagents: [],
    flags: [],
    lastCheck: "none",
    interactive: true,
  };
}

describe("renderSession", () => {
  it("shows each prompt with the work it caused, and lists a local command in the header", async () => {
    const text = renderSession(await digestFile(await transcript(await tmp("render"), "s1234567890", RECORDS)));
    expect(text).toContain("## app s1234567, 11-13 10:00 to 11-13 10:22, 22m");
    expect(text).toContain("2 prompts; 3 tool calls, 1 failed; 560 output tokens; peak context 70k; compacted 1 time");
    expect(text).toContain("Commands Claude Code handled itself: /model");
    expect(text).toContain('1. 10:01 "fix the login bug"');
    expect(text).toContain("2 tool calls (Bash 1, Read 1), 1 failed (Bash 1), 500 output tokens, context 50k to 60k, 2m");
    expect(text).toContain("compacted at 219k, interrupted by the user");
    expect(text).toContain("3. 10:20 (a background task finished)");
    expect(text).not.toContain("—");
  });

  it("shortens quotes, then shows fewer steps, to stay under the cap, and counts what it hides", () => {
    const d = session("big", 200);
    const text = renderSession(d, 2_000);
    expect(estimateTokens(text)).toBeLessThanOrEqual(2_000);
    expect(text).toContain('1. 10:01 "prompt 1 ');
    expect(text).toContain('200. 10:20 "prompt 200 ');
    expect(text).toMatch(/\(1\d\d more steps not shown: [\d,]+ tool calls, 0 failed\)/);
  });
});

describe("renderWeek", () => {
  it("leads with totals across sessions and what was left out", () => {
    const sessions = [session("aaaaaaaa", 3), { ...session("bbbbbbbb", 2), project: "site", peakContext: 90_000, compactions: 0 }];
    const text = renderWeek({ since: "2026-11-08T05:00:00.000Z", sessions, leftOut: { notInteractive: 2, nothingTyped: 1 } });
    expect(text.split("\n").slice(0, 7)).toEqual([
      "Watchful digest: sessions since 2026-11-08 (times UTC)",
      "2 sessions in 2 projects: app 1, site 1",
      "Totals: 5 prompts, 9 tool calls, 0 failed (0%), 5k output tokens",
      "Context: 1 of 2 sessions passed 200k; 1 compacted",
      "Skills: ship 4",
      "Checks: a test, typecheck or build ran in 0 of 2 sessions; 0 ended with one failing",
      "Left out: 2 run by another program, 1 with nothing typed",
    ]);
  });

  it("drops the oldest sessions last, and says how many, when one line each is still too long", () => {
    const sessions = Array.from({ length: 60 }, (_, i) => session(`s${String(i).padStart(7, "0")}`, 5));
    const text = renderWeek({ since: at(0), sessions, leftOut: { notInteractive: 0, nothingTyped: 0 } }, 1_500);
    expect(estimateTokens(text)).toBeLessThanOrEqual(1_500);
    expect(text).toMatch(/\(\d+ older sessions not shown; the totals above count them\)/);
    expect(text).toContain("s0000059");
    expect(text).not.toContain("s0000000");
    expect(text).toContain("60 sessions in 1 project");
  });

  it("says so when there was no session", () => {
    const text = renderWeek({ since: at(0), sessions: [], leftOut: { notInteractive: 0, nothingTyped: 0 } });
    expect(text).toContain("No session you typed in during this time.");
  });
});

describe("signals", () => {
  it("knows a test, typecheck or build from other commands, piped or not", () => {
    expect(isCheck("npm run check 2>&1 | tail -20")).toBe(true);
    expect(isCheck("cd app && npx vitest run test/a.test.ts")).toBe(true);
    expect(isCheck("npm run test:py -- --tier fast")).toBe(true);
    expect(isCheck("git commit -m 'npm test passes'")).toBe(false);
    expect(isCheck("ls test")).toBe(false);
  });

  it("reads a failure from the output, since a piped command exits clean", () => {
    expect(checkFailure(" Test Files  1 failed | 23 passed (24)\n      Tests  1 failed | 160 passed (161)", false)).toBe(
      "Test Files 1 failed | 23 passed (24)",
    );
    expect(checkFailure("src/cli.ts(6,17): error TS6133: 'readFile' is declared but never read.", false)).toContain("error TS6133");
    expect(checkFailure("test:py tier=fast: 62 ok, 1 failing, 0 quarantined", false)).toContain("1 failing");
    expect(checkFailure(" Test Files  26 passed (26)\n      Tests  178 passed (178)", false)).toBeUndefined();
    expect(checkFailure("0 failing", false)).toBeUndefined();
    expect(checkFailure("", true)).toBe("the command exited with an error");
  });

});

describe("the full view of one session", () => {
  const said = (minute: number, id: string, text: string) => ({
    type: "assistant",
    ...base(minute),
    message: { id, model: "claude-test", content: [{ type: "text", text }], usage: { input_tokens: 9, output_tokens: 5 } },
  });
  const output = (minute: number, toolId: string, content: string) => ({
    type: "user",
    ...base(minute),
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content }] },
  });
  const WORK = [
    typed(1, "fix the login bug"),
    reply(1, "m1", 50_000, 100, [["t1", "Edit", { file_path: "/nowhere/app/src/login.ts" }]]),
    result(1, "t1"),
    reply(2, "m2", 51_000, 100, [["t2", "Bash", { command: "npm test 2>&1 | tail -5" }]]),
    output(2, "t2", " Tests  2 failed | 10 passed (12)"),
    reply(3, "m3", 52_000, 100, [["t3", "Bash", { command: "sed -i '' -e 's/a/b/' src/login.ts && npm test 2>&1 | tail -5" }]]),
    output(3, "t3", " Tests  12 passed (12)"),
    said(4, "m4", "Fixed: the login check compared the wrong field. All 12 tests pass."),
    typed(5, "commit it, and tidy the header"),
    reply(5, "m5", 53_000, 100, [["t4", "Bash", { command: "git commit -qm 'Fix login' && git push" }]]),
    result(5, "t4"),
    reply(6, "m6", 54_000, 100, [["t5", "Write", { file_path: "/nowhere/app/src/header.ts" }], ["t6", "AskUserQuestion"]]),
    result(6, "t5"),
    result(6, "t6"),
    said(7, "m7", "Committed and pushed. The header is tidied."),
  ];

  it("records each step's checks, code changes, commits and closing message, and how the session ended", async () => {
    const d = await digestFile(await transcript(await tmp("facts"), "f1234567890", WORK));
    expect(d.prompts[0]).toMatchObject({
      checks: 2,
      checksFailed: 1,
      checkFailure: "Tests 2 failed | 10 passed (12)",
      endedFailing: false,
      closing: "Fixed: the login check compared the wrong field. All 12 tests pass.",
    });
    expect(d.prompts[1]).toMatchObject({ checks: 0, commits: 1, pushes: 1, questions: 1 });
    expect(d.lastCheck).toBe("passed");
  });

  it("says a session ended on a failing check, and that nothing ran when nothing did", async () => {
    const failing = await digestFile(await transcript(await tmp("failing"), "g1234567890", WORK.slice(0, 5)));
    expect(failing.prompts[0].endedFailing).toBe(true);
    expect(failing.lastCheck).toBe("failed");
    const none = await digestFile(await transcript(await tmp("none"), "h1234567890", WORK.slice(0, 3)));
    expect(none.lastCheck).toBe("none");
  });

  it("shows the closing message under each step, and leaves a check that failed and then passed out", async () => {
    const text = renderFullSession(await digestFile(await transcript(await tmp("full"), "f1234567890", WORK)));
    expect(text).toContain("Watchful digest: one session in full (times UTC)");
    expect(text).toContain("Checked: the session's last test, typecheck or build passed");
    expect(text).toContain("Shipped: 1 commit, 1 push");
    expect(text).toContain("Decisions: 0 plans put to you; Claude asked you 1 time");
    expect(text).toContain("Your time: 2 prompts; a step took 3m at the median, 3m at most");
    expect(text).not.toContain("failed");
    expect(text).toContain('   Claude closed with: "Fixed: the login check compared the wrong field. All 12 tests pass."');
    expect(text).toContain("   Facts: 1 commit; 1 push; asked the user 1 time");
  });

  it("says when a step ended with a check failing, in the check's own words", async () => {
    const text = renderFullSession(await digestFile(await transcript(await tmp("left"), "g1234567890", WORK.slice(0, 5))));
    expect(text).toContain("Checked: the session's last test, typecheck or build failed");
    expect(text).toContain('   Facts: the step ended with a test, typecheck or build failing ("Tests 2 failed | 10 passed (12)")');
  });

  it("stays under its cap on a long session by shortening closings before dropping steps", () => {
    const long = session("long0000", 60);
    long.prompts.forEach((p) => (p.closing = "Done. ".repeat(400)));
    const text = renderFullSession(long);
    expect(estimateTokens(text)).toBeLessThanOrEqual(6_000);
    expect(text).toContain("Claude closed with:");
    expect(renderSession(long)).not.toContain("Claude closed with:");
  });
});
