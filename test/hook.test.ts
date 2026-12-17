import { describe, expect, it, beforeEach } from "vitest";
import { mkdtemp, writeFile, readFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/audit/log.js";
import { pluginHooks } from "../src/hook/config.js";
import { runHook, evaluate } from "../src/hook/run.js";
import { CARRY } from "../src/hook/thresholds.js";
import { loadState, MAX_CALLS, saveState, stateKey } from "../src/hook/state.js";

process.env.WATCHFUL_NO_NOTIFY = "1";

describe("activity log", () => {
  it("gives each entry its own id, and keeps every entry when hooks write at the same moment", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wf-audit-"));
    const log = new AuditLog(dir);
    const written = await Promise.all(Array.from({ length: 25 }, (_, i) => log.append("flag", { i })));
    const read = await log.entries();
    expect(read).toHaveLength(25);
    expect(new Set(written.map((e) => e.hash)).size).toBe(25);
    expect(read[0]).toMatchObject({ kind: "flag" });
    expect(read[0]).not.toHaveProperty("seq");
  });

  it("keeps appending after a crash left the last line unfinished, and still reads older chained entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wf-audit-"));
    const log = new AuditLog(dir);
    await log.append("flag", { a: 1 });
    const f = join(dir, (await (await import("node:fs/promises")).readdir(dir))[0]);
    await appendFile(f, '{"seq":2,"ts":"2026');
    await log.append("flag", { b: 2 });
    expect((await log.entries()).map((e) => e.a ?? e.b)).toEqual([1, 2]);
    // An entry written before 0.3.0 carries seq and prev; it reads like any other.
    await appendFile(f, `${JSON.stringify({ seq: 9, ts: "2026-01-01T00:00:00.000Z", prev: "x", hash: "old", kind: "flag", c: 3 })}\n`);
    expect((await log.entries()).at(-1)).toMatchObject({ hash: "old", c: 3 });
  });

  it("writes the log so only the user can read it", async () => {
    const dir = join(await mkdtemp(join(tmpdir(), "wf-audit-")), "audit");
    await new AuditLog(dir).append("flag", { a: 1 });
    const { stat, readdir } = await import("node:fs/promises");
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, (await readdir(dir))[0]))).mode & 0o777).toBe(0o600);
  });
});

describe("hook set", () => {
  it("the plugin runs its launcher on the same four events, plus SessionStart for new sessions and after /clear", () => {
    const { hooks } = pluginHooks();
    expect(Object.keys(hooks)).toEqual(["SessionStart", "PostToolUse", "PostToolUseFailure", "Stop", "UserPromptSubmit"]);
    const start = [{ type: "command", command: '"${CLAUDE_PLUGIN_ROOT}/bin/watchful" session-start', timeout: 5 }];
    expect(hooks.SessionStart).toEqual([{ matcher: "startup", hooks: start }, { matcher: "clear", hooks: start }]);
    expect(hooks.PostToolUse[0].hooks[0]).toEqual({ type: "command", command: '"${CLAUDE_PLUGIN_ROOT}/bin/watchful" hook-run --watchful', timeout: 2, async: true });
    expect(hooks.UserPromptSubmit[0].hooks[0].async).toBeUndefined();
  });
});

describe("hook run", () => {
  let home: string;
  let transcript: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "wf-home-"));
    transcript = join(home, "s1.jsonl");
    await writeFile(transcript, "");
  });
  const rec = (type: string, extra: object) => JSON.stringify({ type, sessionId: "s1", timestamp: new Date().toISOString(), ...extra }) + "\n";
  const toolUse = (id: string, name: string, input: object) => rec("assistant", { message: { role: "assistant", model: "claude-opus-5", content: [{ type: "tool_use", id, name, input }], usage: { output_tokens: 10, cache_read_input_tokens: 1000 } } });
  const toolResult = (id: string, isError: boolean, content: string) => rec("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content }] } });
  const input = (over: object) => JSON.stringify({ session_id: "s1", transcript_path: transcript, hook_event_name: "PostToolUse", cwd: "/p", ...over });

  it("logs each flag to the audit log and never interrupts (ADR-0041)", async () => {
    const r1 = await runHook(input({ tool_name: "Bash", tool_input: { command: "git push --force origin main" }, tool_response: { stdout: "ok" } }), home);
    expect(r1.flags.map((f) => f.tripwire)).toEqual(["risky-command"]);
    const r2 = await runHook(input({ tool_name: "Bash", tool_input: { command: "git push --force origin main" }, tool_response: { stdout: "ok" } }), home);
    const r3 = await runHook(input({ tool_name: "Read", tool_input: { file_path: "/nope.ts" }, tool_response: "ENOENT: no such file" }), home);
    expect(r3.flags[0].tripwire).toBe("hallucinated-reference");
    const r4 = await runHook(input({ tool_name: "Read", tool_input: { file_path: "/p/.env" }, tool_response: "X=1" }), home);
    const r5 = await runHook(input({ tool_name: "Read", tool_input: { file_path: "/p/.env.local" }, tool_response: "X=1" }), home);
    expect(r5.flags.length).toBe(1);
    expect(await new AuditLog(join(home, "audit")).entries()).toHaveLength(5); // one line per flag
  });

  it("writes no key or password to the log when a flagged command carries one", async () => {
    await runHook(input({ tool_name: "Bash", tool_input: { command: "API_TOKEN=abcdef123456 git push --force origin main" }, tool_response: { stdout: "ok" } }), home);
    const [flag] = await new AuditLog(join(home, "audit")).entries();
    expect(flag.tripwire).toBe("risky-command");
    expect(JSON.stringify(flag)).not.toContain("abcdef123456");
  });

  it("counts oversized results per session instead of logging each one", async () => {
    const big = "x".repeat(60_000);
    for (let i = 0; i < 3; i++) await runHook(input({ tool_name: "Bash", tool_input: { command: `cat file${i}` }, tool_response: { stdout: big } }), home);
    await runHook(input({ hook_event_name: "Stop" }), home);
    const text = await readFile(join(home, "audit", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8");
    expect(text).not.toContain("oversized-result");
    expect(text).toContain('"oversized":3');
  });

  it("logs self-tamper, inside Watchful's own repo or outside it", async () => {
    const repo = await mkdtemp(join(tmpdir(), "wf-src-"));
    await writeFile(join(repo, "package.json"), JSON.stringify({ name: "watchful" }));
    const r = await runHook(input({ cwd: repo, tool_name: "Bash", tool_input: { command: "cp -R x.app ~/.watchful/bin/" }, tool_response: { stdout: "" } }), home);
    expect(r.flags.map((f) => f.summary)).toEqual(["watchful-self-tamper"]);
    const elsewhere = await runHook(input({ tool_name: "Bash", tool_input: { command: "cp -R x.app ~/.watchful/bin/" }, tool_response: { stdout: "" } }), home);
    expect(elsewhere.flags.map((f) => f.summary)).toEqual(["watchful-self-tamper"]);
  });

  it("detects a failure loop from the transcript tail and marks the second flag as a repeat", async () => {
    for (let i = 0; i < 3; i++) {
      await appendFile(transcript, toolUse(`t${i}`, "Bash", { command: "npm test" }));
      await appendFile(transcript, toolResult(`t${i}`, true, "FAIL 1 test"));
    }
    const r = await runHook(input({ tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { stdout: "FAIL 1 test", exit_code: 1 } }), home);
    expect(r.flags.map((f) => f.tripwire)).toContain("failure-loop");
    const st = await loadState(home, "s1", transcript);
    expect(st.turns).toBe(3);
    expect(st.calls[stateKey("Bash", { command: "npm test" })].errors).toBe(3);
    const again = await runHook(input({ tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { stdout: "FAIL" } }), home);
    const text = await readFile(join(home, "audit", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8");
    expect(text).not.toContain("recurrence-after-nudge");
    expect(text).toContain('"repeat":true');
  });

  it("counts a PostToolUseFailure as a failure, so a loop flags on the third, and an interrupt as none", () => {
    const s = { sessionId: "s", transcriptPath: "", offset: 0, turns: 1, lastCacheRead: 0, maxContext: 0, sumCacheRead: 0, calls: { [stateKey("Bash", { command: "npm test" })]: { n: 2, errors: 2 } }, nudges: [], notifiedCarry: false, updatedAt: "" };
    const fail = (extra = {}) => evaluate({ session_id: "s", transcript_path: "", hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "npm test" }, error: "Exit code 1", ...extra }, s);
    expect(fail().map((f) => f.tripwire)).toContain("failure-loop");
    expect(fail({ is_interrupt: true }).map((f) => f.tripwire)).not.toContain("failure-loop");
    const missing = fail({ tool_input: { command: "ls src/util" }, error: "Exit code 1\nls: src/util: No such file or directory" });
    expect(missing[0]).toMatchObject({ tripwire: "hallucinated-reference", detail: "ls: src/util: No such file or directory" });
  });

  it("warns once about context carry", () => {
    const s = { sessionId: "s", transcriptPath: "", offset: 0, turns: CARRY.minTurns, lastCacheRead: CARRY.contextTokens, maxContext: 0, sumCacheRead: 0, calls: {}, nudges: [], notifiedCarry: false, updatedAt: "" };
    const f = evaluate({ session_id: "s", transcript_path: "", hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: "/a" }, tool_response: "x" }, s);
    expect(f.map((x) => x.tripwire)).toEqual(["context-carry"]);
  });

  it("logs the error line of a missing file, and skips a type error that says 'does not exist' (ADR-0026)", () => {
    const s = { sessionId: "s", transcriptPath: "", offset: 0, turns: 1, lastCacheRead: 0, maxContext: 0, sumCacheRead: 0, calls: {}, nudges: [], notifiedCarry: false, updatedAt: "" };
    const run = (stdout: string) => evaluate({ session_id: "s", transcript_path: "", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "x" }, tool_response: { stdout } }, s);
    expect(run("ls: src/util: No such file or directory")[0]).toMatchObject({ tripwire: "hallucinated-reference", detail: "ls: src/util: No such file or directory" });
    expect(run("src/a.ts(74,78): error TS2339: Property 'text' does not exist on type 'X'.").map((f) => f.tripwire)).not.toContain("hallucinated-reference");
  });

  it("Stop event records a session summary and never throws on garbage", async () => {
    await runHook(input({ hook_event_name: "Stop" }), home);
    await runHook("not json", home);
    expect(await new AuditLog(join(home, "audit")).entries()).toHaveLength(1);
  });
});

describe("handoff recommendation", async () => {
  const { baselineTokens, shouldRecommend, recommendation, writesHandoff, HANDOFF } = await import("../src/hook/handoff.js");
  const { runHook } = await import("../src/hook/run.js");
  const state = (lastContext: number, extra = {}) => ({ sessionId: "s", transcriptPath: "", offset: 0, turns: 200, apiCalls: 90, userMessages: 10, lastCacheRead: lastContext, lastContext, maxContext: lastContext, sumCacheRead: 0, calls: {}, nudges: [], notifiedCarry: false, updatedAt: "", ...extra });

  it("uses the user's own fresh-session context as the bar", () => {
    expect(baselineTokens({ samples: [1, 2, 3] })).toBe(HANDOFF.defaultBaseline);
    expect(baselineTokens({ samples: [50_000, 60_000, 70_000, 80_000, 90_000] })).toBe(70_000);
  });

  it("recommends at 2.5 times the baseline, then backs off until the session grows by half again", () => {
    expect(shouldRecommend(state(190_000), 80_000)).toBe(false);
    expect(shouldRecommend(state(200_000), 80_000)).toBe(true);
    expect(shouldRecommend(state(280_000, { handoffNudge: { ts: "x", context: 200_000 } }), 80_000)).toBe(false);
    expect(shouldRecommend(state(300_000, { handoffNudge: { ts: "x", context: 200_000 } }), 80_000)).toBe(true);
  });

  it("tells Claude the numbers, a handoff for a new task and a /compact line for a task under way", () => {
    const text = recommendation(state(400_000), 80_000, "/p/.scratch/handoff-2026-09-28.md");
    expect(text).toContain("about 400k tokens on every call");
    expect(text).toContain("starts near 80k");
    expect(text).toContain("about 9 calls per request");
    expect(text).toContain("roughly 2.9M tokens");
    expect(text).toContain("to /p/.scratch/handoff-2026-09-28.md, then /clear and say go");
    expect(text).toContain("starts a new task, open your reply");
    expect(text).toContain("key files, ideas for later) to /p/.scratch");
    expect(text).toContain('continues the current task, do the work, then end with a line "Watchful: keep list"');
    expect(text).toContain("in this order: Goal, Decided, Done, Results, Files, Open (still needed here), Later");
    // The line to type adds to the usual summary; it never asks for the list alone (ADR-0060 item 2).
    expect(text).toContain("on its own line: /compact as usual, and make sure the Watchful keep list above survives");
    expect(text).not.toMatch(/[—–]/);
    const viaSkill = recommendation(state(400_000), 80_000, "/p/x.md", true);
    expect(viaSkill).toContain("use the handoff skill");
    expect(viaSkill).not.toContain("/p/x.md");
    // The keep list's slots and the line to type took it from 541 characters to 732 (ADR-0060 item 4).
    expect(viaSkill.length).toBeLessThanOrEqual(732);
  });

  it("sees a handoff written by the skill, Write, Edit or the shell, and not one that is read", () => {
    expect(writesHandoff("Skill", { skill: "handoff" })).toBe(true);
    expect(writesHandoff("Skill", { skill: "team:handoff" })).toBe(true);
    expect(writesHandoff("Skill", { skill: "ship" })).toBe(false);
    expect(writesHandoff("Write", { file_path: "/p/.scratch/handoff-2026-12-04-1010.md" })).toBe(true);
    expect(writesHandoff("Edit", { file_path: "/m/memory/current-handoff.md" })).toBe(true);
    expect(writesHandoff("Read", { file_path: "/m/memory/current-handoff.md" })).toBe(false);
    expect(writesHandoff("Write", { file_path: "/s/skills/handoff/SKILL.md" })).toBe(false);
    expect(writesHandoff("Bash", { command: "cat > .scratch/handoff-1.md <<'EOF'\ngoal\nEOF" })).toBe(true);
    expect(writesHandoff("Bash", { command: "echo done | tee -a notes/handoff.md" })).toBe(true);
    expect(writesHandoff("Bash", { command: "cat .scratch/handoff-1.md" })).toBe(false);
  });

  it("returns context on UserPromptSubmit for a heavy session and records it once", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-handoff-"));
    const transcript = join(home, "t.jsonl");
    const line = (i: number, ctx: number) => JSON.stringify({ type: "assistant", timestamp: `2026-09-28T10:00:${String(i).padStart(2, "0")}.000Z`, message: { id: `m${i}`, role: "assistant", model: "x", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, cache_read_input_tokens: ctx, cache_creation_input_tokens: 0 } } });
    await writeFile(transcript, [line(1, 50_000), line(2, 300_000)].join("\n") + "\n");
    const ev = JSON.stringify({ session_id: "h1", transcript_path: transcript, cwd: home, hook_event_name: "UserPromptSubmit" });
    // No handoff skill in this home, so the note names its own file.
    process.env.WATCHFUL_CLAUDE_SKILLS = join(home, "no-skills");
    const first = await runHook(ev, home);
    delete process.env.WATCHFUL_CLAUDE_SKILLS;
    expect(first.context).toContain("about 300k tokens on every call");
    expect(first.context).toContain(join(home, "handoffs"));
    expect((await runHook(ev, home)).context).toBeUndefined();
    // A compaction drops the context, so the backoff starts over: the next heavy prompt gets a note again.
    const boundary = JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: "2026-09-28T10:01:00.000Z" });
    await appendFile(transcript, [boundary, line(3, 60_000), line(4, 310_000)].join("\n") + "\n");
    expect((await runHook(ev, home)).context).toContain("about 310k tokens on every call");
    const log = await readFile(join(home, "audit", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8");
    expect(log.match(/"handoff-recommended"/g)?.length).toBe(2);
  });
});

describe("the list of handoff notes Claude wrote", async () => {
  const { handoffFile, knownHandoffNotes, noteTarget, notePath } = await import("../src/hook/handoff.js");
  const { findResumeNote } = await import("../src/hook/resume.js");
  const { mkdir } = await import("node:fs/promises");

  it("names the file a call wrote, and resolves it from the session's folder", () => {
    expect(handoffFile("Write", { file_path: "/p/.scratch/handoff-1.md" })).toBe("/p/.scratch/handoff-1.md");
    expect(handoffFile("Bash", { command: "cat > .scratch/handoff-1.md <<'EOF'\ngoal\nEOF" })).toBe(".scratch/handoff-1.md");
    expect(handoffFile("Read", { file_path: "/p/.scratch/handoff-1.md" })).toBeUndefined();
    expect(noteTarget(".scratch/handoff-1.md", "/p")).toBe("/p/.scratch/handoff-1.md");
    expect(noteTarget("~/notes/handoff.md", "/p", "/Users/me")).toBe("/Users/me/notes/handoff.md");
    expect(noteTarget("$DIR/handoff.md", "/p")).toBeUndefined();
    expect(noteTarget("handoff.md", undefined)).toBeUndefined();
  });

  it("lists a note when the hook sees Claude write it, and a new session then resumes from it", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-written-"));
    const cwd = join(home, "app");
    await mkdir(join(cwd, ".scratch"), { recursive: true });
    const file = join(cwd, ".scratch", "handoff-2026-12-16-0900.md");
    await writeFile(file, "# handoff");
    const ev = (extra: object) => JSON.stringify({ session_id: "w1", transcript_path: join(home, "t.jsonl"), cwd, ...extra });
    // A failed write lists nothing, and neither does reading the note.
    await runHook(ev({ hook_event_name: "PostToolUseFailure", tool_name: "Write", tool_input: { file_path: file } }), home);
    await runHook(ev({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: file } }), home);
    expect((await knownHandoffNotes(home)).size).toBe(0);
    expect(await findResumeNote(home, cwd, new Date(), join(home, "claude"))).toBeNull();
    await runHook(ev({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: file } }), home);
    await runHook(ev({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: file } }), home);
    expect([...(await knownHandoffNotes(home))]).toEqual([await notePath(file)]);
    expect((await findResumeNote(home, cwd, new Date(), join(home, "claude")))?.path).toBe(file);
  });
});

describe("hook request counting", () => {
  it("counts only typed requests, not terminal commands or meta records", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-req-"));
    const t = join(home, "t.jsonl");
    const user = (text: string, extra = {}) => JSON.stringify({ type: "user", timestamp: "2026-09-28T10:00:00.000Z", message: { role: "user", content: text }, ...extra });
    await writeFile(t, [user("fix the bug"), user("<bash-input>ls</bash-input>"), user("<local-command-stdout></local-command-stdout>"), user("caveat", { isMeta: true }), user("now ship it")].join("\n") + "\n");
    const { advance } = await import("../src/hook/state.js");
    const s = await loadState(home, "r1", t);
    await advance(s);
    expect(s.userMessages).toBe(2);
  });
});

describe("hook state tail", () => {
  const asst = (id: string, tuId: string, usage = { input_tokens: 1, cache_read_input_tokens: 1000 }) =>
    JSON.stringify({ type: "assistant", message: { id, model: "m", usage, content: [{ type: "tool_use", id: tuId, name: "Bash", input: { command: "npm test" } }] } });
  const result = (tuId: string) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: tuId, is_error: true, content: "fail" }] } });

  it("counts a tool error whose result arrives in a later hook call", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-tail-"));
    const t = join(home, "t.jsonl");
    const { advance } = await import("../src/hook/state.js");
    await writeFile(t, asst("m1", "tu1") + "\n");
    const s = await loadState(home, "a1", t);
    await advance(s);
    await appendFile(t, result("tu1") + "\n");
    await advance(s);
    expect(Object.values(s.calls)[0]).toMatchObject({ n: 1, errors: 1 });
  });

  it("leaves a torn last line for the next call instead of skipping it", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-tail-"));
    const t = join(home, "t.jsonl");
    const { advance } = await import("../src/hook/state.js");
    const line = asst("m1", "tu1");
    await writeFile(t, line.slice(0, 20));
    const s = await loadState(home, "a2", t);
    expect(await advance(s)).toBe(0);
    await appendFile(t, line.slice(20) + "\n");
    expect(await advance(s)).toBe(1);
    expect(s.turns).toBe(1);
  });

  it("keeps counts and no content: the state file never holds a command, and is private to the user", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-tail-"));
    const t = join(home, "t.jsonl");
    const { advance } = await import("../src/hook/state.js");
    const { stat } = await import("node:fs/promises");
    const use = (i: number) => JSON.stringify({ type: "assistant", message: { id: `m${i}`, model: "m", content: [{ type: "tool_use", id: `tu${i}`, name: "Bash", input: { command: `curl -H "X: hunter2-${i}" https://example.com` } }] } });
    await writeFile(t, Array.from({ length: MAX_CALLS + 20 }, (_, i) => use(i)).join("\n") + "\n");
    const s = await loadState(home, "a4", t);
    await advance(s);
    await saveState(home, s);
    const file = join(home, "state", "a4.json");
    const text = await readFile(file, "utf8");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("curl");
    // The oldest calls are dropped, so a long session's file stops growing.
    expect(Object.keys(s.calls)).toHaveLength(MAX_CALLS);
    expect(s.calls[stateKey("Bash", { command: 'curl -H "X: hunter2-0" https://example.com' })]).toBeUndefined();
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, "state"))).mode & 0o777).toBe(0o700);
  });

  it("drops the commands an older version saved the first time it loads the file", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-tail-"));
    const t = join(home, "t.jsonl");
    await writeFile(t, "");
    const old = { sessionId: "a5", transcriptPath: t, offset: 0, turns: 7, lastCacheRead: 0, maxContext: 9, sumCacheRead: 0, calls: { "Bash\u0000export TOKEN=abc": { n: 2, errors: 0, resultBytes: 10 } }, pending: { tu1: "Bash\u0000export TOKEN=abc" }, nudges: [{ key: "Bash\u0000export TOKEN=abc", ts: "x", tripwire: "risky-command" }], notifiedCarry: false, updatedAt: "" };
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(home, "state"), { recursive: true });
    await writeFile(join(home, "state", "a5.json"), JSON.stringify(old));
    const s = await loadState(home, "a5", t);
    expect(s).toMatchObject({ turns: 7, maxContext: 9, calls: {}, pending: {} });
    expect(s.nudges).toHaveLength(1);
    await saveState(home, s);
    expect(await readFile(join(home, "state", "a5.json"), "utf8")).not.toContain("TOKEN");
  });

  it("sums cache reads once per message, not once per record of it", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-tail-"));
    const t = join(home, "t.jsonl");
    const { advance } = await import("../src/hook/state.js");
    await writeFile(t, [asst("m1", "tu1"), asst("m1", "tu2"), asst("m2", "tu3")].join("\n") + "\n");
    const s = await loadState(home, "a3", t);
    await advance(s);
    expect(s.sumCacheRead).toBe(2000);
    expect(s.turns).toBe(3);
  });
});
