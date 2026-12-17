import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The pages written for an outside reader stay true to the code: every repo path they name exists, and every
 * constant in the tunables table is defined in the file the table gives.
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PAGES = ["ARCHITECTURE.md", "SECURITY.md", "CONTRIBUTING.md", "README.md"];
const page = (name: string): string => readFileSync(join(ROOT, name), "utf8");

/**
 * Paths in backticks that point into the repo. A path with a placeholder or a wildcard is a pattern, not a file.
 * `CLAUDE.md` is left out: on these pages it means a file in the user's project.
 */
function paths(text: string): string[] {
  const root = "README|ARCHITECTURE|SECURITY|CONTRIBUTING|CHANGELOG";
  const re = new RegExp(`\`((?:src|test|plugin|scripts|docs|\\.claude-plugin)/[^\`\\s]*|(?:${root})\\.md|LICENSE|package(?:-lock)?\\.json)\``, "g");
  const found = [...text.matchAll(re)];
  return [...new Set(found.map((m) => m[1]).filter((p) => !/[<>*$]/.test(p)))];
}

describe("the pages for an outside reader", () => {
  it.each(PAGES)("%s names only paths that exist", (name) => {
    const missing = paths(page(name)).filter((p) => !existsSync(join(ROOT, p)));
    expect(missing).toEqual([]);
  });

  it("every folder in the code map exists under src/", () => {
    const map = page("ARCHITECTURE.md").split("## Code map")[1].split("\n## ")[0];
    const names = [...map.matchAll(/^\| ((?:`[\w.]+`(?:, )?)+) \|/gm)].flatMap((m) => [...m[1].matchAll(/`([\w.]+)`/g)].map((n) => n[1]));
    expect(names.length).toBeGreaterThan(15);
    expect(names.filter((n) => !existsSync(join(ROOT, "src", n)))).toEqual([]);
  });

  it("every tunable is a constant defined in the file its row names", () => {
    const table = page("ARCHITECTURE.md").split("## Tunables")[1].split("\n## ")[0];
    const rows = [...table.matchAll(/^\| `([A-Z][A-Z0-9_]+)` \| `(src\/[^`]+)` \|/gm)];
    expect(rows.length).toBeGreaterThan(20);
    const wrong = rows.filter(([, name, file]) => !new RegExp(`\\bconst ${name}\\b`).test(readFileSync(join(ROOT, file), "utf8")));
    expect(wrong.map(([, name, file]) => `${name} in ${file}`)).toEqual([]);
  });

  it("every environment variable the page lists is read where it says", () => {
    const table = page("ARCHITECTURE.md").split("## Environment variables")[1].split("\n## ")[0];
    const rows = [...table.matchAll(/^\| `(WATCHFUL_[A-Z_]+)` \| .* \| `(src\/[^`]+)` \|/gm)];
    expect(rows.map((r) => r[1]).sort()).toEqual(["WATCHFUL_CLAUDE_HISTORY", "WATCHFUL_CLAUDE_PROJECTS", "WATCHFUL_CLAUDE_SKILLS", "WATCHFUL_HOME"]);
    for (const [, name, file] of rows) expect(readFileSync(join(ROOT, file), "utf8")).toContain(`process.env.${name}`);
  });

  it("the hook table matches the hooks the plugin ships", () => {
    const hooks = JSON.parse(readFileSync(join(ROOT, "plugin", "hooks", "hooks.json"), "utf8")).hooks as Record<string, unknown>;
    const table = page("ARCHITECTURE.md").split("## Hooks")[1].split("\n## ")[0];
    const listed = [...table.matchAll(/^\| ([A-Z][A-Za-z]+)[ |]/gm)].map((m) => m[1]).filter((n) => n !== "Event");
    expect(listed.sort()).toEqual(Object.keys(hooks).sort());
  });
});
