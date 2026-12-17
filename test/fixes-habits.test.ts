import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withHabit, withoutHabit } from "../src/fixes/habits.js";
import { planLine, saveFix, undoFix } from "../src/fixes/index.js";

const LOOP = "- If the same step fails twice, stop. Say what failed, then try a different approach before running it again.";
const REREAD = "- Read a large doc or log once and keep what you need from it. Always reread a code file before you edit it.";

describe("habit lines (ADR-0028)", () => {
  it("adds a Habits section once, then adds later lines inside it, never twice", () => {
    const one = withHabit("# Notes\n\nKeep it short.\n", LOOP);
    expect(one).toEqual({ added: true, after: `# Notes\n\nKeep it short.\n\n<!-- watchful:habits -->\n## Habits\n\n${LOOP}\n<!-- /watchful:habits -->\n` });
    const two = withHabit(one.after, REREAD);
    expect(two.after).toContain(`${LOOP}\n${REREAD}\n<!-- /watchful:habits -->`);
    expect(withHabit(two.after, LOOP)).toEqual({ after: two.after, added: false });
    expect(withHabit(null, LOOP).after).toBe(`<!-- watchful:habits -->\n## Habits\n\n${LOOP}\n<!-- /watchful:habits -->\n`);
  });

  it("takes out only its own line, drops the section once empty, and changes nothing when the line is gone", () => {
    const both = withHabit(withHabit("# Notes\n", LOOP).after, REREAD).after;
    const left = withoutHabit(both, LOOP)!;
    expect(left).not.toContain(LOOP);
    expect(left).toContain(REREAD);
    expect(withoutHabit(left, REREAD)).toBe("# Notes\n");
    expect(withoutHabit("# Notes\n", LOOP)).toBeUndefined();
  });
});

/** A project folder with an instructions file. */
async function world() {
  const tmp = await mkdtemp(join(tmpdir(), "wf-habit-"));
  const file = join(tmp, "task-board", "CLAUDE.md");
  await mkdir(join(tmp, "task-board"), { recursive: true });
  await writeFile(file, "# task-board\n\nRun tests with pytest.\n");
  return { file };
}

describe("planning, saving, and undoing a line", () => {
  it("writes each line to the file, and undoes one without the other", async () => {
    const { file } = await world();
    const a = await saveFix(await planLine(file, LOOP));
    expect(a.file).toBe(file);
    expect(a.habit).toBe(LOOP);
    const plan = await planLine(file, REREAD);
    expect(plan.lines).toEqual([REREAD]);
    await saveFix(plan);
    expect(await undoFix(a)).toEqual({ ok: true });
    const text = await readFile(file, "utf8");
    expect(text).not.toContain(LOOP);
    expect(text).toContain(REREAD);
    expect((await undoFix(a)).ok).toBe(false);
  });

  it("has nothing to add when the line is already there", async () => {
    const { file } = await world();
    await saveFix(await planLine(file, LOOP));
    expect((await planLine(file, LOOP)).lines).toEqual([]);
  });
});
