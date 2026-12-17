import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { knownHandoffNotes, recordHandoffNote } from "../src/hook/handoff.js";
import { SWEEP, sweepHandoffs, sweepMessage, sweepPlan, trashDir } from "../src/hook/sweep.js";
import { turnOff } from "../src/off/index.js";
import { DAY_MS } from "../src/util/time.js";
import { g } from "./helpers/git.js";

const now = new Date("2026-12-07T12:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY_MS);

/** A Watchful home with a handoffs folder and a project folder with .scratch. */
async function world(): Promise<{ home: string; cwd: string }> {
  const root = await mkdtemp(join(tmpdir(), "wf-sweep-"));
  const w = { home: join(root, "home"), cwd: join(root, "my-app") };
  await mkdir(join(w.cwd, ".scratch", "feature"), { recursive: true });
  await mkdir(join(w.home, "handoffs"), { recursive: true });
  return w;
}

async function note(path: string, when: Date): Promise<string> {
  await writeFile(path, "# handoff");
  await utimes(path, when, when);
  return path;
}

/** A note in the project that Watchful saw Claude write. */
async function written(home: string, path: string, when: Date): Promise<string> {
  await note(path, when);
  await recordHandoffNote(home, path);
  return path;
}

const start = (cwd: string, source = "startup") => JSON.stringify({ source, cwd });

describe("sweeping out-of-date handoff notes (ADR-0059)", () => {
  it("moves a note last changed 8 days ago and leaves one from 6 days ago", async () => {
    const w = await world();
    const old = await written(w.home, join(w.cwd, ".scratch", "handoff-2026-11-29-0900.md"), daysAgo(8));
    const recent = await written(w.home, join(w.cwd, ".scratch", "handoff-2026-12-01-0900.md"), daysAgo(6));
    expect(await sweepHandoffs(w.home, w.cwd, now)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(await readdir(trashDir(w.home))).toEqual(["my-app-handoff-2026-11-29-0900.md"]);
  });

  it("moves old notes from Watchful's own handoffs folder, whatever project they were for", async () => {
    const w = await world();
    await note(join(w.home, "handoffs", "other-app-2026-11-01-0900.md"), daysAgo(36));
    await note(join(w.home, "handoffs", "my-app-2026-12-06-0900.md"), daysAgo(1));
    expect(await sweepHandoffs(w.home, w.cwd, now)).toBe(1);
    expect(await readdir(join(w.home, "handoffs"))).toEqual(["my-app-2026-12-06-0900.md"]);
    expect(await readdir(trashDir(w.home))).toEqual(["other-app-2026-11-01-0900.md"]);
  });

  it("leaves a note that git tracks", async () => {
    const w = await world();
    g(w.cwd, ["init", "-q", "-b", "main"]);
    const tracked = await written(w.home, join(w.cwd, ".scratch", "handoff-2026-09-29-2059.md"), daysAgo(60));
    g(w.cwd, ["add", ".scratch/handoff-2026-09-29-2059.md"]);
    const untracked = await written(w.home, join(w.cwd, ".scratch", "handoff-2026-09-30-0912.md"), daysAgo(60));
    expect(await sweepHandoffs(w.home, w.cwd, now)).toBe(1);
    expect(existsSync(tracked)).toBe(true);
    expect(existsSync(untracked)).toBe(false);
  });

  it("leaves files at paths Watchful does not hand out", async () => {
    const w = await world();
    const kept = [
      await written(w.home, join(w.cwd, ".scratch", "feature", "handoff-2026-09-29.md"), daysAgo(60)),
      await written(w.home, join(w.cwd, ".scratch", "spec.md"), daysAgo(60)),
      await written(w.home, join(w.cwd, ".scratch", "handoff-notes.md"), daysAgo(60)),
      await written(w.home, join(w.cwd, "handoff-2026-09-29-0900.md"), daysAgo(60)),
    ];
    expect(await sweepHandoffs(w.home, w.cwd, now)).toBe(0);
    expect(kept.every((p) => existsSync(p))).toBe(true);
    expect(existsSync(trashDir(w.home))).toBe(false);
  });

  it("leaves a note Claude did not write here, even at a path Watchful hands out", async () => {
    const w = await world();
    const mine = await note(join(w.cwd, ".scratch", "handoff-2026-11-01-0900.md"), daysAgo(36));
    expect(await sweepHandoffs(w.home, w.cwd, now)).toBe(0);
    expect(existsSync(mine)).toBe(true);
  });

  it("forgets a note once it has moved, so the list stays short", async () => {
    const w = await world();
    await written(w.home, join(w.cwd, ".scratch", "handoff-2026-11-01-0900.md"), daysAgo(36));
    const recent = await written(w.home, join(w.cwd, ".scratch", "handoff-2026-12-06-0900.md"), daysAgo(1));
    expect((await knownHandoffNotes(w.home)).size).toBe(2);
    await sweepHandoffs(w.home, w.cwd, now);
    expect([...(await knownHandoffNotes(w.home))].map((p) => p.split("/").pop())).toEqual([recent.split("/").pop()]);
  });

  it("keeps a moved note for the keep period, then deletes it", async () => {
    const w = await world();
    await written(w.home, join(w.cwd, ".scratch", "handoff-2026-11-01-0900.md"), daysAgo(36));
    await sweepHandoffs(w.home, w.cwd, now);
    const later = (days: number) => new Date(now.getTime() + days * DAY_MS);
    await sweepHandoffs(w.home, w.cwd, later(SWEEP.keepDays - 1));
    expect(await readdir(trashDir(w.home))).toHaveLength(1);
    await sweepHandoffs(w.home, w.cwd, later(SWEEP.keepDays + 1));
    expect(await readdir(trashDir(w.home))).toHaveLength(0);
  });

  it("keeps both when two notes would get the same name in the trash folder", async () => {
    const w = await world();
    await written(w.home, join(w.cwd, ".scratch", "handoff-2026-11-01-0900.md"), daysAgo(36));
    await sweepHandoffs(w.home, w.cwd, now);
    await written(w.home, join(w.cwd, ".scratch", "handoff-2026-11-01-0900.md"), daysAgo(36));
    await sweepHandoffs(w.home, w.cwd, now);
    expect(await readdir(trashDir(w.home))).toHaveLength(2);
  });
});

describe("the sweep at session start", () => {
  it("says how many notes moved, on a new session and after /clear", async () => {
    const w = await world();
    await written(w.home, join(w.cwd, ".scratch", "handoff-2026-11-01-0900.md"), daysAgo(36));
    await written(w.home, join(w.cwd, ".scratch", "handoff-2026-11-02-0900.md"), daysAgo(35));
    const plan = await sweepPlan(w.home, start(w.cwd), now);
    expect(plan.moved).toBe(2);
    expect(plan.message).toBe(sweepMessage(2, w.home));
    expect(plan.message).toContain("moved 2 handoff notes older than 7 days");
    await written(w.home, join(w.cwd, ".scratch", "handoff-2026-11-03-0900.md"), daysAgo(34));
    expect((await sweepPlan(w.home, start(w.cwd, "clear"), now)).moved).toBe(1);
  });

  it("writes the trash folder with ~ for the user's home", () => {
    expect(sweepMessage(1, "/Users/me/.watchful", "/Users/me")).toBe(
      "Watchful: moved 1 handoff note older than 7 days.\n  Where: ~/.watchful/trash/handoffs (kept 30 days)",
    );
  });

  it("says nothing when nothing moved", async () => {
    const w = await world();
    expect(await sweepPlan(w.home, start(w.cwd), now)).toEqual({ moved: 0, cwd: w.cwd, message: undefined });
  });

  it("moves nothing when Watchful is off, on a resumed session, or on input it cannot read", async () => {
    const w = await world();
    const old = await written(w.home, join(w.cwd, ".scratch", "handoff-2026-11-01-0900.md"), daysAgo(36));
    expect((await sweepPlan(w.home, start(w.cwd, "resume"), now)).moved).toBe(0);
    expect((await sweepPlan(w.home, "not json", now)).moved).toBe(0);
    await turnOff(w.home);
    expect((await sweepPlan(w.home, start(w.cwd), now)).moved).toBe(0);
    expect(existsSync(old)).toBe(true);
  });
});
