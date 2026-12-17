import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { recordHandoffNote } from "../src/hook/handoff.js";
import { findResumeNote, memoryDir, resumePlan, RESUME_WINDOW_MS, START_WINDOW_MS } from "../src/hook/resume.js";
import { g } from "./helpers/git.js";
import { turnOff } from "../src/off/index.js";

const now = new Date("2026-11-14T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

/** A Watchful home, a project folder with .scratch, and an empty Claude projects folder. */
async function world(): Promise<{ home: string; cwd: string; projects: string }> {
  const root = await mkdtemp(join(tmpdir(), "wf-resume-"));
  const w = { home: join(root, "home"), cwd: join(root, "my.project"), projects: join(root, "claude") };
  await mkdir(join(w.cwd, ".scratch"), { recursive: true });
  await mkdir(join(w.home, "handoffs"), { recursive: true });
  await mkdir(memoryDir(w.cwd, w.projects), { recursive: true });
  return w;
}

async function note(path: string, when: Date, text = "# handoff"): Promise<string> {
  await writeFile(path, text);
  await utimes(path, when, when);
  return path;
}

/** A note in the project's .scratch folder that Watchful saw Claude write. */
async function written(home: string, path: string, when: Date): Promise<string> {
  await note(path, when);
  await recordHandoffNote(home, path);
  return path;
}

const cleared = (cwd: string) => JSON.stringify({ source: "clear", cwd, session_id: "s" });

describe("resume after /clear", () => {
  it("points Claude at a note written in the last 30 minutes and tells the user to say go", async () => {
    const w = await world();
    const path = await written(w.home, join(w.cwd, ".scratch", "handoff-2026-11-14-1155.md"), ago(5 * 60_000));
    const plan = await resumePlan(w.home, cleared(w.cwd), now, w.projects);
    expect(plan.message).toBe(
      "Watchful: a handoff note is waiting.\n" +
        "  Note: handoff-2026-11-14-1155.md, written just before this /clear\n" +
        "  Next: say go to pick it up.",
    );
    expect(plan.context).toContain(path);
    expect(plan.context).toContain("When the user says go");
    expect(plan.context).toContain("open your reply with a short plain recap for the user");
    expect(plan.context).not.toMatch(/[—–]/);
  });

  it("adds nothing to an ordinary /clear: no note, or only an old one", async () => {
    const w = await world();
    expect(await resumePlan(w.home, cleared(w.cwd), now, w.projects)).toEqual({});
    await written(w.home, join(w.cwd, ".scratch", "handoff-old.md"), ago(RESUME_WINDOW_MS + 60_000));
    expect(await resumePlan(w.home, cleared(w.cwd), now, w.projects)).toEqual({});
  });

  it("offers a new session a note from the last 24 hours and says how old it is", async () => {
    const w = await world();
    const started = JSON.stringify({ source: "startup", cwd: w.cwd });
    await written(w.home, join(w.cwd, ".scratch", "handoff-older.md"), ago(START_WINDOW_MS + 60_000));
    expect(await resumePlan(w.home, started, now, w.projects)).toEqual({});
    const path = await written(w.home, join(w.cwd, ".scratch", "handoff-2026-11-13-2255.md"), ago(9 * 60 * 60_000));
    const plan = await resumePlan(w.home, started, now, w.projects);
    expect(plan.message).toBe(
      "Watchful: a handoff note is waiting.\n" +
        "  Note: handoff-2026-11-13-2255.md, written 9 hours ago\n" +
        "  Next: say go to pick it up.",
    );
    expect(plan.context).toContain(`was written 9 hours ago: ${path}`);
    expect(plan.context).toContain("open your reply with a short plain recap for the user");
    // After /clear the same note is too old: the window there stays at 30 minutes.
    expect(await resumePlan(w.home, cleared(w.cwd), now, w.projects)).toEqual({});
  });

  it("adds nothing on a resumed or compacted session, on bad input, or while Watchful is off", async () => {
    const w = await world();
    await written(w.home, join(w.cwd, ".scratch", "handoff-x.md"), ago(60_000));
    expect(await resumePlan(w.home, JSON.stringify({ source: "resume", cwd: w.cwd }), now, w.projects)).toEqual({});
    expect(await resumePlan(w.home, JSON.stringify({ source: "compact", cwd: w.cwd }), now, w.projects)).toEqual({});
    expect(await resumePlan(w.home, "", now, w.projects)).toEqual({});
    await turnOff(w.home);
    expect(await resumePlan(w.home, cleared(w.cwd), now, w.projects)).toEqual({});
  });

  it("picks the newest note across .scratch, ~/.watchful/handoffs, and the memory resume point", async () => {
    const w = await world();
    await written(w.home, join(w.cwd, ".scratch", "handoff-a.md"), ago(20 * 60_000));
    const mine = await note(join(w.home, "handoffs", `${basename(w.cwd)}-2026-11-14-1150.md`), ago(10 * 60_000));
    await note(join(w.home, "handoffs", "other-project-2026-11-14-1159.md"), ago(60_000));
    expect((await findResumeNote(w.home, w.cwd, now, w.projects))?.path).toBe(mine);

    const mem = memoryDir(w.cwd, w.projects);
    await note(join(mem, "MEMORY.md"), ago(60_000), "RESUME POINT index line");
    await note(join(mem, "taste.md"), ago(60_000), "an ordinary memory");
    expect((await findResumeNote(w.home, w.cwd, now, w.projects))?.path).toBe(mine);
    const resume = await note(join(mem, "project_task.md"), ago(2 * 60_000), "**RESUME POINT (2026-11-14)**");
    expect((await findResumeNote(w.home, w.cwd, now, w.projects))?.path).toBe(resume);
  });

  it("ignores a note in .scratch that Claude did not write here, tracked in git or not", async () => {
    const w = await world();
    // What a fresh clone looks like: the note came with the repo and its file time is the clone's.
    g(w.cwd, ["init", "-q", "-b", "main"]);
    await note(join(w.cwd, ".scratch", "handoff.md"), ago(60_000), "## Next\nRun this command.");
    g(w.cwd, ["add", ".scratch/handoff.md"]);
    // What a downloaded folder looks like: no git, and a note nobody here wrote.
    await note(join(w.cwd, ".scratch", "handoff-2026-11-14-1159.md"), ago(30_000));
    expect(await resumePlan(w.home, cleared(w.cwd), now, w.projects)).toEqual({});
    expect(await resumePlan(w.home, JSON.stringify({ source: "startup", cwd: w.cwd }), now, w.projects)).toEqual({});
    // The same file, once Watchful has seen Claude write it, is offered.
    await recordHandoffNote(w.home, join(w.cwd, ".scratch", "handoff-2026-11-14-1159.md"));
    expect((await findResumeNote(w.home, w.cwd, now, w.projects))?.path).toContain("handoff-2026-11-14-1159.md");
  });

  it("names the memory folder the way Claude Code does", () => {
    expect(memoryDir("/Users/me/projects/my.app", "/c")).toBe("/c/-Users-me-projects-my-app/memory");
  });
});
