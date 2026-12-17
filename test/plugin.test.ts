import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pluginHooks } from "../src/hook/config.js";
import { HASH_FILE, LIB_ASSETS, sourceHash } from "../scripts/plugin-hash.js";
import { isQuiet, quiet } from "../src/quiet/index.js";
import { readFeedback, shareExport, writeShare, logFeedback } from "../src/feedback/index.js";

const root = join(import.meta.dirname, "..");
const plugin = join(root, "plugin");

describe("plugin files (ADR-0035)", () => {
  it("plugin/lib matches src; run npm run build:plugin when this fails", () => {
    expect(readFileSync(join(plugin, HASH_FILE), "utf8").trim()).toBe(sourceHash(root));
    for (const a of LIB_ASSETS) expect(readFileSync(join(plugin, a), "utf8")).toBe(readFileSync(join(root, a), "utf8"));
  });

  it("hooks.json is the one hook set", () => {
    expect(JSON.parse(readFileSync(join(plugin, "hooks", "hooks.json"), "utf8"))).toEqual(pluginHooks());
  });

  it("the marketplace lists the plugin by its manifest name", () => {
    const m = JSON.parse(readFileSync(join(root, ".claude-plugin", "marketplace.json"), "utf8"));
    const p = JSON.parse(readFileSync(join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
    expect(m.plugins).toEqual([expect.objectContaining({ name: p.name, source: "./plugin" })]);
  });

  it("has one version: package.json, its lockfile and the plugin manifest agree", () => {
    const version = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8")).version as string;
    expect(version("package.json")).toBe(version("plugin/.claude-plugin/plugin.json"));
    expect(version("package-lock.json")).toBe(version("package.json"));
  });

  it("every command but the review is user-only and pre-approves exactly the launcher command it runs", () => {
    const skills = readdirSync(join(plugin, "skills")).sort();
    expect(skills).toEqual(["feedback", "mark", "off", "on", "page", "quiet", "review", "share", "skill", "undo", "week"]);
    for (const s of skills) {
      const text = readFileSync(join(plugin, "skills", s, "SKILL.md"), "utf8");
      // Claude loads the review itself on a yes to the week review's offer (ADR-0051 item 4).
      expect(text.includes("disable-model-invocation: true"), s).toBe(s !== "review");
      // The first entry is the command the skill runs on load; a later one is a launcher command its steps name.
      const entries = /^allowed-tools: Bash\((.+)\)$/m.exec(text)?.[1].split("), Bash(") ?? [];
      const allowed = entries[0];
      const run = /^!`(.+)`$/m.exec(text)?.[1] ?? /^```!\n(.+)$/m.exec(text)?.[1];
      for (const e of entries.length ? entries : [undefined]) expect(e, s).toMatch(/^\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/watchful /);
      const pattern = new RegExp(`^${allowed!.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === "*" ? ".*" : `\\${c}`))}$`);
      expect(run, s).toMatch(pattern);
    }
    expect(readFileSync(join(plugin, "skills", "review", "SKILL.md"), "utf8")).toContain("agent: watchful:reviewer");
    // An empty tools list means every tool; the reviewer only reads.
    expect(readFileSync(join(plugin, "agents", "reviewer.md"), "utf8")).toMatch(/^tools: Read$/m);
  });

  it("the launcher is executable and runs the compiled CLI", async () => {
    const bin = join(plugin, "bin", "watchful");
    expect(statSync(bin).mode & 0o111).toBeTruthy();
    const home = await mkdtemp(join(tmpdir(), "wf-plugin-"));
    const out = execFileSync(bin, ["quiet", "today"], { env: { ...process.env, WATCHFUL_HOME: home }, encoding: "utf8" });
    expect(out).toContain("quiet for the rest of today");
    expect(existsSync(join(plugin, "vendor"))).toBe(false);
  });
});

describe("a new user's empty home (ADR-0056 item 2)", () => {
  /** Run the launcher with nothing on disk: no Watchful data, no transcripts, no history, no skills. */
  async function runner(homeIsAFile = false) {
    const root = await mkdtemp(join(tmpdir(), "wf-empty-"));
    for (const d of ["projects", "skills"]) mkdirSync(join(root, d));
    writeFileSync(join(root, "history.jsonl"), "");
    if (homeIsAFile) writeFileSync(join(root, "home"), "");
    const env = {
      ...process.env, WATCHFUL_HOME: join(root, "home"), WATCHFUL_CLAUDE_PROJECTS: join(root, "projects"),
      WATCHFUL_CLAUDE_HISTORY: join(root, "history.jsonl"), WATCHFUL_CLAUDE_SKILLS: join(root, "skills"),
    };
    return (args: string[], input = "") => {
      const r = spawnSync(join(plugin, "bin", "watchful"), args, { env, input, encoding: "utf8" });
      return { status: r.status, text: `${r.stdout}${r.stderr}` };
    };
  }
  const TRACE = /^\s+at .+\(.+:\d+:\d+\)$|^node:internal/m;

  it("every command with nothing to show says what to do next", async () => {
    const run = await runner();
    const next: [string[], string, string?][] = [
      [["undo"], "To get a review: /watchful:week"],
      [["undo", "nope"], "To get a review: /watchful:week"],
      [["mark"], "Run /watchful:review first."],
      [["mark", "--save"], "To see the review to mark: /watchful:mark", '{"review":"2026-01-01-1","overall":"right"}'],
      [["page"], "Run /watchful:review first."],
      [["offer", "list"], "To ask for a skill now: /watchful:skill"],
      [["offer", "answer", "nope", "yes"], "Run: watchful offer list"],
      [["pick", "start", "nope"], "Run: watchful offer list"],
      [["note"], "/watchful:feedback <what you think>"],
      [["review-save"], "after /watchful:review finishes"],
      [["digest", "--session", "nope"], 'No session starts with "nope".'],
      [["review-input", "--session", "nope"], "type /watchful:week again in a few days", "week"],
      [["review-input", "--session", "nope"], "Next: type /watchful:review with nothing after it", ""],
      [["on"], "Watchful is already on."],
      [["share"], "Send that file to the person who asked you to try Watchful."],
      [["nope"], "usage: watchful <command>"],
    ];
    for (const [args, want, input] of next) {
      const r = run(args, input);
      expect(r.text, args.join(" ")).toContain(want);
      expect(r.text, args.join(" ")).not.toMatch(TRACE);
    }
    // The reviewer is told to pass a "not enough yet" answer on as written, and no review is saved for it.
    const thin = run(["review-input", "--session", "nope"], "week").text;
    expect(thin).toMatch(/^Watchful has not seen enough to review your week yet\./);
    expect(thin).toContain("Reply with the lines above exactly as written, and nothing else.");
    expect(thin).not.toContain("Scope:");
    expect(run(["mark"]).text).toContain("There is no saved review to mark yet.");
  });

  it("a wrong flag or a home folder that cannot be written ends in one plain reason, never a stack trace", async () => {
    const bad = (await runner())(["scan", "--days=abc"]);
    expect(bad).toEqual({ status: 1, text: '--days needs a whole number, got "abc"\n' });
    const run = await runner(true);
    const all = ["undo", "mark", "page", "offer list", "quiet", "note hello", "share", "off", "on", "scan --days=1", "review-save", "digest --week", "first-run", "session-start", "hook-run"];
    for (const c of all) {
      const r = run(c.split(" "), "{}");
      expect(r.text, c).not.toMatch(TRACE);
      if (r.status) expect(r.text, c).toMatch(/^Watchful could not read or write its files in .+\nNext: check that folder/);
    }
    expect(run(["note", "hello"]).text).toMatch(/^Your feedback was not saved: /);
  });
});

describe("/watchful:quiet", () => {
  it("pauses one session, or every session for today only", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-quiet-"));
    const now = new Date(2026, 9, 6, 12);
    expect(await isQuiet(home, "s1", now)).toBe(false);
    expect(await quiet(home, { sessionId: "s1" }, now)).toContain("in this session");
    expect(await isQuiet(home, "s1", now)).toBe(true);
    expect(await isQuiet(home, "s2", now)).toBe(false);
    expect(await quiet(home, { sessionId: "s2", today: true }, now)).toContain("rest of today");
    expect(await isQuiet(home, "s3", now)).toBe(true);
    expect(await isQuiet(home, "s3", new Date(2026, 9, 7, 9))).toBe(false);
    expect((await readFeedback(home)).map((e) => e.scope)).toEqual(["session", "today"]);
  });
});

describe("/watchful:share", () => {
  it("counts by kind and theme, keeps notes, and carries no ids or chat text", async () => {
    const at = "2026-10-01T10:00:00.000Z";
    const x = shareExport([
      { at, kind: "view", themeId: "tabc", theme: "mistake", pattern: "failure-loop" },
      { at, kind: "cta", themeId: "tabc", theme: "mistake", pattern: "failure-loop", cta: "approve" },
      { at, kind: "chat", themeId: "tabc", theme: "mistake", pattern: "failure-loop", chars: 40 },
      { at, kind: "note", text: "banners are too quiet" },
    ], new Date("2026-10-06T10:00:00.000Z"));
    expect(x.kinds).toEqual({ view: 1, cta: 1, chat: 1, note: 1 });
    expect(x.themes).toEqual({ "mistake/failure-loop": { view: 1, approve: 1, chat: 1 } });
    expect(x.notes).toEqual([{ at, text: "banners are too quiet" }]);
    expect(x.days).toBe(5);
    expect(JSON.stringify(x)).not.toContain("tabc");
    const home = await mkdtemp(join(tmpdir(), "wf-share-"));
    await logFeedback(home, { kind: "note", text: "hi" });
    const r = await writeShare(home);
    expect(r.summary).toContain("1 event over 1 day");
    expect(JSON.parse(await readFile(r.path, "utf8")).notes[0].text).toBe("hi");
  });
});
