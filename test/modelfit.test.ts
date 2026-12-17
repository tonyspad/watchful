import { beforeEach, describe, expect, it } from "vitest";
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fitStopped, recordFitShown } from "../src/hook/modelfit.js";
import { runHook } from "../src/hook/run.js";
import { loadState } from "../src/hook/state.js";
import { FIT } from "../src/hook/thresholds.js";

process.env.WATCHFUL_NO_NOTIFY = "1";

describe("the model-fit note (ADR-0062)", () => {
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
  const typed = (text: string) => rec("user", { message: { role: "user", content: [{ type: "text", text }] } });
  const reply = (over: { model?: string; out?: number; context?: number; tools?: number } = {}) =>
    rec("assistant", {
      message: {
        id: `m${n++}`,
        role: "assistant",
        model: over.model ?? "claude-fable-5-2",
        content: [
          { type: "text", text: "done" },
          ...Array.from({ length: over.tools ?? 0 }, (_, i) => ({ type: "tool_use", id: `t${n}-${i}`, name: "Read", input: { file_path: `/f${i}` } })),
        ],
        usage: { input_tokens: 100, output_tokens: over.out ?? 200, cache_read_input_tokens: over.context ?? 20_000 },
      },
    });
  const effort = (level: string) =>
    rec("api-request", { querySource: "repl_main_thread", params: { model: "claude-fable-5-2", output_config: { effort: level } } });
  /** `count` requests, each answered by one reply. */
  const jobs = (count: number, over: Parameters<typeof reply>[0] = {}) =>
    Array.from({ length: count }, (_, i) => typed(`small ask ${i}`) + reply(over)).join("");
  const prompt = (text = "next ask", session = "s1") =>
    runHook(JSON.stringify({ session_id: session, transcript_path: transcript, hook_event_name: "UserPromptSubmit", cwd: "/p", prompt: text }), home);

  it("fires once, after the first 5 requests were small jobs on a top model", async () => {
    await appendFile(transcript, effort("high") + jobs(FIT.jobs));
    const r = await prompt();
    expect(r.message).toBe(
      "Watchful: this session's first 5 requests were small jobs on Fable at high effort.\n" +
        "  Cost: about $0.15 so far at API prices; about $0.03 on Sonnet.\n" +
        "  Next: type /model sonnet, then /effort low, for small jobs like these.",
    );
    expect(r.context).toBeUndefined();
    await appendFile(transcript, typed("next ask") + reply());
    expect((await prompt()).message).toBeUndefined();
  });

  it("is silent before the fifth request is done", async () => {
    await appendFile(transcript, jobs(FIT.jobs - 1));
    expect((await prompt()).message).toBeUndefined();
  });

  it("names no effort when the transcript does not record one", async () => {
    await appendFile(transcript, jobs(FIT.jobs));
    const { message } = await prompt();
    expect(message).toContain("were small jobs on Fable.");
    expect(message).toContain("Next: type /model sonnet for small jobs like these.");
  });

  it("is silent on a cheaper model", async () => {
    await appendFile(transcript, jobs(FIT.jobs, { model: "claude-sonnet-5-5" }));
    expect((await prompt()).message).toBeUndefined();
  });

  it.each([
    ["wrote a lot", { out: FIT.maxOutput + 1 }],
    ["made many tool calls", { tools: FIT.maxCalls + 1 }],
  ])("is silent when one of the five requests %s", async (_name, hard) => {
    await appendFile(transcript, jobs(2) + typed("build it") + reply(hard) + jobs(2));
    expect((await prompt()).message).toBeUndefined();
  });

  it("is silent when a tool call failed in one of the five", async () => {
    const failed = rec("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", is_error: true, content: "no" }] } });
    await appendFile(transcript, jobs(4) + typed("run it") + reply({ tools: 1 }) + failed + reply());
    expect((await prompt()).message).toBeUndefined();
  });

  it("is silent when the context is already large, so a switch would rewrite a lot of cache", async () => {
    await appendFile(transcript, jobs(FIT.jobs, { context: FIT.maxContext }));
    expect((await prompt()).message).toBeUndefined();
  });

  it("is silent when the session is past its sixth request", async () => {
    await appendFile(transcript, jobs(FIT.jobs + 2));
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

  it("stops for good after 3 showings in a row that no switch followed (item 4)", async () => {
    for (const id of ["a", "b", "c"]) await recordFitShown(home, id);
    expect(await fitStopped(home)).toBe(true);
    await appendFile(transcript, jobs(FIT.jobs));
    expect((await prompt()).message).toBeUndefined();
  });
});
