import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rulesFor, withAskRules, withoutAskRules } from "../src/fixes/askrules.js";
import { askRulesFor, saveFix, undoFix } from "../src/fixes/index.js";

describe("ask rules (ADR-0027)", () => {
  it("adds only rules Claude does not already ask about or block, and keeps every other setting", () => {
    const before = JSON.stringify({ defaultMode: "auto", permissions: { allow: ["Bash(ls *)"], ask: ["Bash(sudo *)"], deny: ["Bash(git clean *)"] } });
    const { after, added } = withAskRules(before, rulesFor(["sudo", "git-clean-force", "git-reset-hard"]));
    expect(added).toEqual(["Bash(git reset --hard *)"]);
    expect(JSON.parse(after!)).toEqual({ defaultMode: "auto", permissions: { allow: ["Bash(ls *)"], ask: ["Bash(sudo *)", "Bash(git reset --hard *)"], deny: ["Bash(git clean *)"] } });
    expect(withAskRules(before, rulesFor(["sudo"])).added).toEqual([]);
  });

  it("creates the file's permissions when there are none, and refuses a file that is not JSON", () => {
    expect(JSON.parse(withAskRules(null, ["Bash(sudo *)"]).after!)).toEqual({ permissions: { ask: ["Bash(sudo *)"] } });
    expect(withAskRules("{ not json", ["Bash(sudo *)"])).toEqual({ added: [] });
  });

  it("takes out only Watchful's rules, and drops what it created empty", () => {
    const mine = ["Bash(sudo *)"];
    expect(JSON.parse(withoutAskRules(JSON.stringify({ a: 1, permissions: { ask: ["Bash(sudo *)", "Bash(npm publish *)"] } }), mine)!)).toEqual({ a: 1, permissions: { ask: ["Bash(npm publish *)"] } });
    expect(JSON.parse(withoutAskRules(JSON.stringify({ a: 1, permissions: { ask: ["Bash(sudo *)"] } }), mine)!)).toEqual({ a: 1 });
    expect(withoutAskRules(JSON.stringify({ permissions: { ask: [] } }), mine)).toBeUndefined();
  });
});

async function world() {
  const tmp = await mkdtemp(join(tmpdir(), "wf-ask-"));
  await mkdir(join(tmp, ".claude"), { recursive: true });
  const settings = join(tmp, ".claude", "settings.json");
  await writeFile(settings, `${JSON.stringify({ defaultMode: "auto" }, null, 2)}\n`);
  return { tmp, settings };
}

describe("saving and undoing ask rules", () => {
  it("plans the rules, saves over the settings it read, and undo keeps later changes", async () => {
    const { tmp, settings } = await world();
    const plan = await askRulesFor(["rm-rf"], { userHome: tmp });
    expect(plan.lines).toContain("Bash(rm -rf *)");
    const applied = await saveFix(plan);
    expect(applied.rules).toEqual(plan.lines);
    const edited = JSON.parse(await readFile(settings, "utf8")) as { model?: string };
    edited.model = "opus";
    await writeFile(settings, JSON.stringify(edited));
    expect(await undoFix(applied)).toEqual({ ok: true });
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ defaultMode: "auto", model: "opus" });
    expect((await undoFix(applied)).ok).toBe(false);
  });
});
