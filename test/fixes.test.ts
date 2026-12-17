import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, draftLines, errorLine, fileMapBlock, missedPath, withBlock, withoutBlock, type MissInput } from "../src/fixes/filemap.js";
import { auditFlags } from "../src/audit/log.js";
import { fileMapFor, saveFix, undoFix, undoPageFix } from "../src/fixes/index.js";
import { pageFixes } from "../src/fixes/saved.js";

describe("error lines (ADR-0026)", () => {
  it("keeps missing files and commands, skips type errors and grep output that quote the phrase", () => {
    expect(errorLine("ls: src/util: No such file or directory")).toBe("ls: src/util: No such file or directory");
    expect(errorLine("(eval):1: command not found: timeout")).toBe("(eval):1: command not found: timeout");
    expect(errorLine("src/a.ts(74,78): error TS2339: Property 'text' does not exist on type 'X'.")).toBeUndefined();
    expect(errorLine('src/threads/copy.ts:69:  subheader: "It reached for a file that does not exist",')).toBeUndefined();
  });

  it("finds the missing path in each tool's wording", () => {
    expect(missedPath("FileNotFoundError: [Errno 2] No such file or directory: 'scripts/x/eval.py'")).toBe("scripts/x/eval.py");
    expect(missedPath("(eval):cd:1: no such file or directory: scripts/media/labeling")).toBe("scripts/media/labeling");
    expect(missedPath("ugrep: warning: build_actions.py: No such file or directory")).toBe("build_actions.py");
    expect(missedPath("jq: error: Could not open file /Users/me/.watchful/serve.lock: No such file or directory")).toBe("/Users/me/.watchful/serve.lock");
    expect(missedPath("warning: could not open directory 'a/b/a/b/': No such file or directory")).toBe("a/b/a/b");
    expect(missedPath("ls: -a: No such file or directory")).toBeUndefined();
  });
});

describe("sorting misses by cause", () => {
  const root = "/r/task-board";
  const files = ["scripts/lab/eval.py", "scripts/lab/train.py", "build.py", "public/data/a.json"];
  const on = new Set(["/r/task-board/scripts/lab", "/r/task-board/scripts/lab/eval.py", "/r/task-board/scripts/lab/.venv/bin/python"]);
  const base: MissInput = { command: "x", cwd: root, root, files, exists: (p) => on.has(p) };
  const at = (result: string, over: Partial<MissInput> = {}) => classify({ ...base, result, ...over });

  it("finds the real folder of a file Claude reached for in the wrong place", () => {
    expect(at("python3: can't open: No such file or directory: 'train.py'")).toEqual({ kind: "folder", real: "scripts/lab/train.py" });
    const sub = { cwd: `${root}/scripts/lab` };
    expect(at("No such file or directory: 'scripts/lab/eval.py'", sub)).toEqual({ kind: "folder", real: "scripts/lab/eval.py", startedIn: "scripts/lab" });
    expect(at("warning: could not open directory 'scripts/lab/scripts/lab/': No such file or directory", sub)).toEqual({ kind: "folder", real: "scripts/lab", startedIn: "scripts/lab" });
  });

  it("leaves out what a list of folders would not fix", () => {
    expect(at("No such file or directory: '/private/tmp/claude-501/x/scratchpad/d6.html'")).toEqual({ kind: "skip", why: "temporary" });
    expect(at("cat: /Users/me/.watchful/serve.lock: No such file or directory")).toEqual({ kind: "skip", why: "outside" });
    expect(at("ls: scripts/lab/eval.py: No such file or directory")).toEqual({ kind: "skip", why: "check" });
    expect(at("ls: src/notify.ts: No such file or directory")).toEqual({ kind: "skip", why: "nowhere" });
    expect(at("error TS2339: Property 'total' does not exist on type 'X'.")).toEqual({ kind: "skip", why: "not-a-file" });
    expect(classify({ ...base, result: undefined })).toEqual({ kind: "skip", why: "unreadable" });
  });

  it("counts a missing command, unless Claude was only asking whether it exists", () => {
    expect(at("(eval):1: command not found: timeout")).toEqual({ kind: "tool", name: "timeout" });
    expect(at("(eval):1: command not found: ant", { command: "which ant claude; ant auth status" })).toEqual({ kind: "skip", why: "check" });
  });

  it("reads a command's name as plain text: g++ is a name, never a pattern", () => {
    expect(at("zsh: command not found: g++", { command: "g++ -o app main.cpp" })).toEqual({ kind: "tool", name: "g++" });
    expect(at("zsh: command not found: g++", { command: "which g++ || echo none" })).toEqual({ kind: "skip", why: "check" });
    expect(at("zsh: command not found: c(", { command: "c( x" })).toEqual({ kind: "tool", name: "c(" });
  });

  it("drafts one line per folder, the start-folder rule, and one line per command", () => {
    const lines = draftLines([
      { kind: "folder", real: "scripts/lab/eval.py", startedIn: "scripts/lab" },
      { kind: "folder", real: "scripts/lab/train.py" },
      { kind: "folder", real: "scripts/lab/.venv/bin/python", startedIn: "scripts/lab" },
      { kind: "folder", real: "scripts/lab", startedIn: "scripts/lab" },
      { kind: "tool", name: "timeout" },
      { kind: "skip", why: "temporary" },
    ]);
    expect(lines).toEqual([
      "- `scripts/lab/` holds `.venv/`, `eval.py`, `train.py`.",
      "- Sessions often start inside `scripts/lab/`. Paths in this file are from the project's top folder, so check `pwd` first.",
      "- `timeout` is not installed on this Mac. Run the command without it.",
    ]);
    expect(draftLines([{ kind: "skip", why: "outside" }])).toEqual([]);
  });
});

describe("the saved section", () => {
  const block = fileMapBlock(["- `a/` holds `b`."]);

  it("goes at the end, replaces itself next time, and comes out cleanly", () => {
    const once = withBlock("# Notes\n\nKeep it short.\n", block);
    expect(once).toBe(`# Notes\n\nKeep it short.\n\n${block}\n`);
    const again = withBlock(once, fileMapBlock(["- `c/` holds `d`."]));
    expect(again).toContain("`c/` holds");
    expect(again).not.toContain("`a/` holds");
    expect(withoutBlock(once)).toBe("# Notes\n\nKeep it short.\n");
    expect(withBlock(null, block)).toBe(`${block}\n`);
    expect(withoutBlock("no section here")).toBeUndefined();
  });
});

/** A git repo with a file in a subfolder, one logged miss for it, and the transcript that holds the error. */
async function world() {
  const tmp = await mkdtemp(join(tmpdir(), "wf-fix-"));
  const repo = join(tmp, "task-board");
  await mkdir(join(repo, "scripts", "lab"), { recursive: true });
  await writeFile(join(repo, "scripts", "lab", "eval.py"), "print(1)\n");
  await writeFile(join(repo, "CLAUDE.md"), "# task-board\n\nRun tests with pytest.\n");
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "add", "."]);
  const home = join(tmp, "watchful");
  const projects = join(tmp, "projects");
  await mkdir(join(home, "audit"), { recursive: true });
  await mkdir(join(projects, "-task-board"), { recursive: true });
  const ts = new Date().toISOString();
  const flag = { kind: "flag", ts, hash: "f".repeat(64), sessionId: "s1", cwd: repo, tool: "Bash", toolUseId: "tu1", tripwire: "hallucinated-reference", severity: "S1", summary: "Bash targeted something that does not exist", evidence: "python3 eval.py" };
  await writeFile(join(home, "audit", `${ts.slice(0, 10)}.jsonl`), JSON.stringify(flag) + "\n");
  const use = { message: { content: [{ type: "tool_use", id: "tu1", input: { command: "python3 eval.py" } }] } };
  const result = { message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "python3: can't open file: [Errno 2] No such file or directory: 'eval.py'" }] } };
  await writeFile(join(projects, "-task-board", "s1.jsonl"), [use, result].map((r) => JSON.stringify(r)).join("\n") + "\n");
  return { tmp, repo, home, projects, flags: await auditFlags(home) };
}

describe("planning, saving, and undoing the file map", () => {
  it("drafts from the transcript, saves only over the text it was drafted against, and undoes", async () => {
    const { tmp, repo, home, projects, flags } = await world();
    const plan = await fileMapFor(home, flags, repo, { projectsDir: projects, userHome: tmp });
    expect(plan.file).toBe(join(repo, "CLAUDE.md"));
    expect(plan.lines).toEqual(["- `scripts/lab/` holds `eval.py`."]);
    expect([plan.used, plan.total]).toEqual([1, 1]);
    expect(existsSync(join(home, "fixes", "calls.json"))).toBe(true);

    await writeFile(plan.file, "# task-board\n\nEdited meanwhile.\n");
    await expect(saveFix(plan)).rejects.toThrow(/changed since this was drafted/);
    await writeFile(plan.file, plan.before!);

    const applied = await saveFix(plan);
    expect(await readFile(plan.file, "utf8")).toContain("## Where things live");
    expect(await undoFix(applied)).toEqual({ ok: true });
    expect(await readFile(plan.file, "utf8")).toBe("# task-board\n\nRun tests with pytest.\n");
  });

  it("undo keeps edits made after the save, and changes nothing once the section is gone", async () => {
    const { tmp, repo, home, projects, flags } = await world();
    const plan = await fileMapFor(home, flags, repo, { projectsDir: projects, userHome: tmp });
    const applied = await saveFix(plan);
    await writeFile(plan.file, `${applied.after}\nA line the user added.\n`);
    expect(await undoFix(applied)).toEqual({ ok: true });
    expect(await readFile(plan.file, "utf8")).toBe("# task-board\n\nRun tests with pytest.\n\nA line the user added.\n");
    expect((await undoFix(applied)).ok).toBe(false);
  });
});

describe("a fix saved on the old page", () => {
  it("is listed until undone, and undo puts the old text back", async () => {
    const { tmp, repo, home, projects, flags } = await world();
    const applied = await saveFix(await fileMapFor(home, flags, repo, { projectsDir: projects, userHome: tmp }));
    await mkdir(join(home, "threads"), { recursive: true });
    await writeFile(join(home, "threads", "t0123456789.json"), JSON.stringify({ status: "done", followUps: [], actions: [], applied }));
    expect((await pageFixes(home)).map((x) => x.id)).toEqual(["t0123456789"]);
    expect(await undoPageFix(home, "nope")).toBeUndefined();
    expect(await undoPageFix(home, "t0123456789")).toContain("has its old text back");
    expect(await readFile(join(repo, "CLAUDE.md"), "utf8")).toBe("# task-board\n\nRun tests with pytest.\n");
    expect(await pageFixes(home)).toEqual([]);
    expect(await undoPageFix(home, "t0123456789")).toBeUndefined();
  });
});
