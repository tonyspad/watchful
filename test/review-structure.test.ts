import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionDigest } from "../src/digest/index.js";
import { checkProjects, findings, projectRoots, readProbe, structureLines, type Probe } from "../src/review/structure.js";

const NOW = new Date("2026-12-04T12:00:00Z");
const ago = (days: number) => NOW.getTime() - days * 86_400_000;
const CLEAN: Probe = { isRepo: true, hasNotes: true, envOpen: [], envTracked: [], hasRemote: true, unpushed: { n: 0 }, stale: { n: 0 } };
const ids = (p: Partial<Probe>) => findings({ ...CLEAN, ...p }, NOW.getTime()).map((f) => f.id);

describe("a project's findings (ADR-0054 item 4)", () => {
  it("finds nothing in a repo that is pushed, ignores its env file and has a CLAUDE.md", () => {
    expect(ids({})).toEqual([]);
    // Today's open work and this week's commits are ordinary.
    expect(ids({ unpushed: { n: 4, oldest: ago(1) } })).toEqual([]);
  });

  it("lists what is exposed, most serious first", () => {
    const all = ids({ envTracked: [".env"], envOpen: [".env.local"], hasRemote: false, stale: { n: 3, oldest: ago(60) }, hasNotes: false });
    expect(all).toEqual(["keys in git", "keys not ignored", "no remote", "old uncommitted work", "no CLAUDE.md"]);
    expect(ids({ isRepo: false, hasRemote: false })).toEqual(["no git"]);
    expect(ids({ unpushed: { n: 2, oldest: ago(9) } })).toEqual(["not pushed"]);
  });
});

describe("the folders checked", () => {
  it("are the repos the sessions worked in, not the home folder or a folder that only holds them", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-structure-"));
    await mkdir(join(home, "projects", "app", "scripts", ".."), { recursive: true });
    await mkdir(join(home, "projects", "app", ".git"));
    await mkdir(join(home, "projects", "app", "scripts"));
    await mkdir(join(home, "notes"));
    const at = (cwd: string) => ({ cwd }) as SessionDigest;
    const roots = projectRoots([at(home), at(join(home, "projects")), at(join(home, "projects", "app", "scripts")), at(join(home, "notes")), at(join(home, "gone")), at("/elsewhere")], home);
    expect(roots).toEqual([join(home, "notes"), join(home, "projects", "app")]);
  });
});

describe("the check as data points", () => {
  const read = (by: Record<string, Partial<Probe>>) => async (root: string) => ({ ...CLEAN, ...by[root] });

  it("always has a line, and says so when nothing is exposed", async () => {
    expect(structureLines([])).toEqual(["File structure check: no project folder to check this week."]);
    const clean = await checkProjects(["/h/a", "/h/b"], NOW, read({}));
    expect(structureLines(clean)).toEqual(["File structure check: 2 projects checked (a, b). Nothing to de-risk."]);
  });

  it("gives the worst 2 projects a line each with the fix, and names the rest", async () => {
    const checked = await checkProjects(["/h/a", "/h/b", "/h/c", "/h/d"], NOW, read({
      "/h/a": { hasNotes: false },
      "/h/b": { hasRemote: false, hasNotes: false },
      "/h/c": { envOpen: [".env.local"] },
    }));
    expect(structureLines(checked)).toEqual([
      "File structure check: 4 projects checked (c, b, a, d), 3 with something to de-risk.",
      '  c: .env.local is not in .gitignore, so the next "git add" of everything would commit its keys. To fix: add .env.local to .gitignore.',
      "  b: it has no remote, so the only copy is on this Mac. To fix: push it to a private GitHub repo. Also: no CLAUDE.md.",
      "  Not shown for room: a (no CLAUDE.md).",
    ]);
  });
});

describe("reading a real folder", () => {
  it("sees an env file git would add, work left for weeks, and no remote", async () => {
    const root = await mkdtemp(join(tmpdir(), "wf-probe-"));
    execFileSync("git", ["init", "-q", root]);
    await writeFile(join(root, ".gitignore"), ".env.local\n");
    await writeFile(join(root, ".env"), "KEY=1\n");
    await writeFile(join(root, ".env.local"), "KEY=1\n");
    await writeFile(join(root, ".env.example"), "KEY=\n");
    await writeFile(join(root, "old.md"), "x\n");
    await utimes(join(root, "old.md"), new Date(ago(30)), new Date(ago(30)));
    const p = await readProbe(root, NOW.getTime());
    expect(p).toMatchObject({ isRepo: true, hasNotes: false, envOpen: [".env"], envTracked: [], hasRemote: false, unpushed: { n: 0 } });
    expect(p.stale).toEqual({ n: 1, oldest: ago(30) });
    expect((await readProbe(tmpdir(), NOW.getTime())).isRepo).toBe(false);
  });
});
