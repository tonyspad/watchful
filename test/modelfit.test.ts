import { beforeEach, describe, expect, it } from "vitest";
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fitPaused, recordFitFollowed, recordFitShown } from "../src/hook/modelfit.js";
import { runHook } from "../src/hook/run.js";
import { loadState } from "../src/hook/state.js";
import { FIT } from "../src/hook/thresholds.js";

process.env.WATCHFUL_NO_NOTIFY = "1";

describe("the model-fit note (ADR-0064)", () => {
  let home: string;
  let transcript: string;
  let n = 0;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "wf-fit-"));
    transcript = join(home, "s1.jsonl");
    await writeFile(transcript, "");
  });
  const rec = (type: string, extra: object) =>
    JSON.stringify({ type, sessionId: "s1", timestamp: new Date().toISOString(), ...extra }) + "\n";
  const typed = (text: string, mode?: string) =>
    rec("user", { permissionMode: mode, message: { role: "user", content: [{ type: "text", text }] } });
  type Call = [name: string, input?: object];
  const reply = (over: { model?: string; out?: number; context?: number; calls?: Call[] } = {}) =>
    rec("assistant", {
      message: {
        id: `m${n++}`,
        role: "assistant",
        model: over.model ?? "claude-fable-5-2",
        content: [
          { type: "text", text: "done" },
          ...(over.calls ?? []).map(([name, input], i) => ({ type: "tool_use", id: `t${n}-${i}`, name, input: input ?? {} })),
        ],
        usage: { input_tokens: 100, output_tokens: over.out ?? 200, cache_read_input_tokens: over.context ?? 20_000 },
      },
    });
  const effort = (level: string) =>
    rec("api-request", { querySource: "repl_main_thread", params: { model: "claude-fable-5-2", output_config: { effort: level } } });
  /** `count` requests, each answered by one reply. */
  const jobs = (count: number, over: Parameters<typeof reply>[0] = {}, mode?: string) =>
    Array.from({ length: count }, (_, i) => typed(`ask ${i}`, mode) + reply(over)).join("");
  const prompt = (text = "next ask", session = "s1") =>
    runHook(JSON.stringify({ session_id: session, transcript_path: transcript, hook_event_name: "UserPromptSubmit", cwd: "/p", prompt: text }), home);
  const OPUS = { model: "claude-opus-5-5", out: 600 };
  const EDIT_DOC: Call[] = [["Read", { file_path: "/p/notes/plan.md" }], ["Edit", { file_path: "/p/notes/plan.md" }]];

  // The six built sessions of the plan's gate: three that should get the note, three that should not.
  it("fires on a chat on Fable at high effort, once", async () => {
    await appendFile(transcript, effort("high") + jobs(FIT.jobs));
    const r = await prompt();
    expect(r.message).toBe(
      "Watchful: this session's 5 requests so far were chat and document work on Fable at high effort.\n" +
        "  Cost: about $0.15 so far at API prices; about $0.03 on Sonnet.\n" +
        "  Next: type /model sonnet, then /effort low, for work like this.",
    );
    expect(r.context).toBeUndefined();
    await appendFile(transcript, typed("next ask") + reply());
    expect((await prompt()).message).toBeUndefined();
  });

  it("fires on a chat on Opus, and names no effort when the transcript records none", async () => {
    await appendFile(transcript, jobs(FIT.jobs, OPUS));
    const { message } = await prompt();
    expect(message).toContain("5 requests so far were chat and document work on Opus.");
    expect(message).toContain("Next: type /model sonnet for work like this.");
  });

  it("fires on document editing on Opus", async () => {
    await appendFile(transcript, jobs(FIT.jobs, { ...OPUS, calls: EDIT_DOC }));
    expect((await prompt()).message).toContain("chat and document work on Opus.");
  });

  it("is silent on a chat typed in plan mode", async () => {
    await appendFile(transcript, jobs(FIT.jobs, OPUS, "plan"));
    expect((await prompt()).message).toBeUndefined();
  });

  it("is silent on a chat with one shell call", async () => {
    await appendFile(transcript, jobs(2, OPUS) + typed("what is here") + reply({ ...OPUS, calls: [["Bash", { command: "ls" }]] }) + jobs(2, OPUS));
    expect((await prompt()).message).toBeUndefined();
  });

  it("is silent on a cheaper model", async () => {
    await appendFile(transcript, jobs(FIT.jobs, { model: "claude-sonnet-5-5" }));
    expect((await prompt()).message).toBeUndefined();
  });

  it("is silent before the fifth request is done", async () => {
    await appendFile(transcript, jobs(FIT.jobs - 1));
    expect((await prompt()).message).toBeUndefined();
  });

  it("fires at any later point, when the session is still all chat", async () => {
    await appendFile(transcript, jobs(FIT.jobs + 4, OPUS));
    expect((await prompt()).message).toContain("this session's 9 requests so far");
  });

  it.each<[string, Call[]]>([
    ["edited a code file", [["Edit", { file_path: "/p/src/app.ts" }]]],
    ["started a subagent", [["Agent", {}]]],
    ["left plan mode", [["ExitPlanMode", {}]]],
  ])("is silent when one request %s", async (_name, calls) => {
    await appendFile(transcript, jobs(2) + typed("do it") + reply({ calls }) + jobs(2));
    expect((await prompt()).message).toBeUndefined();
  });

  it("is silent when a tool call failed in one request", async () => {
    const failed = rec("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", is_error: true, content: "no" }] } });
    await appendFile(transcript, jobs(4) + typed("read it") + reply({ calls: [["Read", { file_path: "/p/a.md" }]] }) + failed + reply());
    expect((await prompt()).message).toBeUndefined();
  });

  it("is silent while a switch would not pay back: a large context and short replies", async () => {
    // Opus to Sonnet saves about $0.17 over 5 more requests here; re-writing 100k of cache costs $0.25.
    await appendFile(transcript, jobs(FIT.jobs, { model: "claude-opus-5-5", out: 200, context: 100_000 }));
    expect((await prompt()).message).toBeUndefined();
  });

  it("marks the showing as followed when a cheaper model runs afterwards", async () => {
    await appendFile(transcript, jobs(FIT.jobs));
    await prompt();
    await appendFile(transcript, typed("next ask") + reply({ model: "claude-sonnet-5-5" }));
    await prompt();
    const log = JSON.parse(await readFile(join(home, "modelfit.json"), "utf8"));
    expect(log.shown).toMatchObject([{ sessionId: "s1", followed: true }]);
    expect((await loadState(home, "s1", transcript)).modelNudge?.followed).toBe(true);
  });

  const day = (d: number) => new Date(Date.UTC(2026, 11, d));

  it("pauses for 10 days after 3 showings in a row that no switch followed, then resumes (item 4)", async () => {
    for (const id of ["a", "b"]) await recordFitShown(home, id);
    expect(await fitPaused(home)).toBe(false);
    await recordFitShown(home, "c");
    expect(await fitPaused(home)).toBe(true);
    await appendFile(transcript, jobs(FIT.jobs));
    expect((await prompt()).message).toBeUndefined();
  });

  it("starts a fresh count of 3 when the pause ends", async () => {
    for (const id of ["a", "b", "c"]) await recordFitShown(home, id, day(1));
    expect(await fitPaused(home, day(10))).toBe(true);
    expect(await fitPaused(home, day(12))).toBe(false);
    await recordFitShown(home, "d", day(12));
    await recordFitShown(home, "e", day(13));
    expect(await fitPaused(home, day(13))).toBe(false);
    await recordFitShown(home, "f", day(14));
    expect(await fitPaused(home, day(15))).toBe(true);
  });

  it("does not pause when one of the last 3 showings was followed, and a follow lifts the pause it set", async () => {
    await recordFitShown(home, "a");
    await recordFitFollowed(home, "a");
    for (const id of ["b", "c"]) await recordFitShown(home, id);
    expect(await fitPaused(home)).toBe(false);
    await recordFitShown(home, "d");
    expect(await fitPaused(home)).toBe(true);
    await recordFitFollowed(home, "d");
    expect(await fitPaused(home)).toBe(false);
  });
});
