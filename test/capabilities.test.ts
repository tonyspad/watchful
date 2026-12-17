import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * What Watchful's code is able to do, checked against the source. SECURITY.md states these limits; this test is
 * what keeps the statement true. A change that needs one of these abilities has to change this file, where a
 * reviewer will see it.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : name.endsWith(".ts") ? [p] : [];
  });
}

const sources = files(SRC).map((p) => ({ rel: relative(SRC, p), text: readFileSync(p, "utf8") }));
/** The source with comments and string contents removed, so a word in a sentence is not read as code. */
const code = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (s) => (/^["'](node:|\.)/.test(s) ? s : '""'));
const hits = (re: RegExp): string[] => sources.filter((f) => re.test(code(f.text))).map((f) => f.rel);

describe("what the code can do", () => {
  it("makes no network call: no network module, no fetch, no socket", () => {
    expect(hits(/from\s+"node:(http|https|http2|net|tls|dgram|dns)"/)).toEqual([]);
    expect(hits(/\b(fetch|XMLHttpRequest|WebSocket|EventSource)\s*\(/)).toEqual([]);
  });

  it("runs no code it was not shipped with: no eval, no Function, no import of a computed path", () => {
    expect(hits(/\beval\s*\(|\bnew\s+Function\s*\(|\bimport\s*\(\s*[^"'\s)]/)).toEqual([]);
    expect(hits(/from\s+"node:(vm|worker_threads|cluster)"/)).toEqual([]);
  });

  it("starts child processes in three modules, never through a shell", () => {
    expect(hits(/from\s+"node:child_process"/).sort()).toEqual(["connectors/index.ts", "fixes/index.ts", "util/proc.ts"]);
    expect(hits(/\bshell\s*:/)).toEqual([]);
    // `exec` here is child_process.exec, which runs a shell; a regular expression's `.exec(` is not it.
    expect(hits(/(?<![.\w])exec(Sync)?\s*\(/)).toEqual([]);
  });

  it("runs only git, and one detached copy of itself for the daily scan", () => {
    const programs = new Set<string>();
    for (const f of sources) {
      for (const m of f.text.matchAll(/\b(?:run|execFileSync|execFile)\(\s*("[^"]+"|[A-Za-z_.]+)/g)) programs.add(m[1]);
    }
    expect([...programs].sort()).toEqual(['"git"']);
    const detached = sources.filter((f) => /\bspawnDetached\(/.test(code(f.text))).map((f) => f.rel);
    expect(detached.sort()).toEqual(["cli.ts", "util/proc.ts"]);
  });

  it("writes files through the shared helpers, so Watchful's own files are private", () => {
    // Only util/fs.ts may call the raw write functions; review/store.ts creates a review with an exclusive
    // write and passes the private mode itself.
    expect(hits(/\b(writeFile|appendFile|writeFileSync|appendFileSync|copyFile|createWriteStream)\s*\(/).sort()).toEqual([
      "review/store.ts",
      "util/fs.ts",
    ]);
    expect(sources.find((f) => f.rel === "review/store.ts")!.text).toContain('{ flag: "wx", mode: PRIVATE_FILE }');
  });

  it("reads four environment variables, all of them folder overrides", () => {
    const names = new Set<string>();
    for (const f of sources) for (const m of f.text.matchAll(/process\.env\.([A-Z0-9_]+)/g)) names.add(m[1]);
    expect([...names].sort()).toEqual([
      "WATCHFUL_CLAUDE_HISTORY",
      "WATCHFUL_CLAUDE_PROJECTS",
      "WATCHFUL_CLAUDE_SKILLS",
      "WATCHFUL_HOME",
    ]);
  });
});
