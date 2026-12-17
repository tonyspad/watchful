import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOff, offMessage, turnOff, turnOn } from "../src/off/index.js";
import { runHook } from "../src/hook/run.js";

// Tests must never send the developer a real banner.
process.env.WATCHFUL_NO_NOTIFY = "1";

const home = () => mkdtemp(join(tmpdir(), "wf-off-"));

/** A risky Bash call in a session with a transcript, so the hook has something to flag. */
async function riskyCall(h: string): Promise<string> {
  const transcript = join(h, "t.jsonl");
  await writeFile(transcript, "");
  return JSON.stringify({ session_id: "s1", transcript_path: transcript, cwd: h, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "rm -rf ~/work" }, tool_response: { stdout: "" } });
}

describe("the kill switch (ADR-0029)", () => {
  it("silences the hook while off: no flags, no audit entry; on brings it back", async () => {
    const h = await home();
    await turnOff(h);
    expect(await isOff(h)).toBe(true);
    expect((await runHook(await riskyCall(h), h)).flags).toEqual([]);
    expect(existsSync(join(h, "audit")) ? await readdir(join(h, "audit")) : []).toEqual([]);
    expect(await turnOn(h)).toBe(true);
    expect(await turnOn(h)).toBe(false);
    expect((await runHook(await riskyCall(h), h)).flags.map((f) => f.tripwire)).toContain("risky-command");
  });

  it("lists the fixes saved on the old page that stay", async () => {
    const h = await home();
    await mkdir(join(h, "threads"));
    await writeFile(join(h, "threads", "t0000000001.json"), JSON.stringify({ status: "done", applied: { file: "/p/task-board/CLAUDE.md" } }));
    await writeFile(join(h, "threads", "t0000000002.json"), JSON.stringify({ status: "dismissed", applied: { file: "/p/x/CLAUDE.md", undoneAt: "y" } }));
    const r = await turnOff(h);
    expect(r.kept).toEqual(["/p/task-board/CLAUDE.md"]);
    const msg = offMessage(r);
    expect(msg).toContain("Fixes you approved stay in place (1): /p/task-board/CLAUDE.md.");
    expect(msg).toContain("/watchful:on");
  });
});
