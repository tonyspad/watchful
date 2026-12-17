import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeSlug, HOME_PROJECT, sessionProject } from "../src/util/repo.js";

/** A friend's Mac: code in ~/code, not ~/projects, and a username that isn't the developer's. */
async function friendHome(): Promise<{ home: string; repo: string }> {
  const home = join(await mkdtemp(join(tmpdir(), "wf-port-")), "Users", "sam.lee");
  const repo = join(home, "code", "my-app");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(join(repo, "web", "src"), { recursive: true });
  await writeFile(join(repo, "CLAUDE.md"), "Use pnpm, never npm.\n");
  await mkdir(join(home, ".claude", "projects", claudeSlug(home), "memory"), { recursive: true });
  await writeFile(join(home, ".claude", "projects", claudeSlug(home), "memory", "MEMORY.md"), "- prefers short answers\n");
  await writeFile(join(home, ".claude", "CLAUDE.md"), "Be brief.\n");
  return { home, repo };
}

describe("portability", () => {
  it("names a session's project from its cwd, wherever the user keeps code", async () => {
    const { home, repo } = await friendHome();
    expect(sessionProject(join(repo, "web", "src"), "ignored", home)).toBe("my-app");
    expect(sessionProject(home, "ignored", home)).toBe(HOME_PROJECT);
    expect(sessionProject(join(home, "scratch"), "ignored", home)).toBe("scratch");
  });

  it("falls back to the transcript folder name, with the friend's home prefix removed", async () => {
    const { home } = await friendHome();
    expect(sessionProject(undefined, claudeSlug(home), home)).toBe(HOME_PROJECT);
    expect(sessionProject(undefined, `${claudeSlug(home)}-code-my-app`, home)).toBe("code-my-app");
  });

  it("encodes a path the way Claude Code names its project folders", () => {
    expect(claudeSlug("/Users/me/co.de/my_app")).toBe("-Users-me-co-de-my-app");
  });

  it("leaves no developer-specific path in src/", async () => {
    const hits: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (/-Users-|\/Users\/|~\/projects/.test(await readFile(p, "utf8"))) hits.push(p);
      }
    };
    await walk(join(import.meta.dirname, "..", "src"));
    expect(hits).toEqual([]);
  });

  it("names no one person in src/ or plugin/: the reader is the user", async () => {
    const hits: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (/\b(owner|Owner)\b|[a-z]Owner\b/.test(await readFile(p, "utf8"))) hits.push(p);
      }
    };
    for (const d of ["src", "plugin"]) await walk(join(import.meta.dirname, "..", d));
    expect(hits).toEqual([]);
  });
});
