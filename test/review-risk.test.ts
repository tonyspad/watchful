import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeCommand } from "../src/analysis/command.js";
import { markReview, undoRule } from "../src/review/marks.js";
import { deletedOutside, riskLines } from "../src/review/risk.js";
import { loadReviews, openReview } from "../src/review/store.js";
import type { FlagEntry } from "../src/audit/log.js";

const WEEK = Date.parse("2026-11-28T00:00:00Z");
const day = (d: number, h = 12) => `2026-12-0${d}T${String(h).padStart(2, "0")}:00:00.000Z`;

let seq = 0;
function flag(cwd: string, o: Partial<FlagEntry>): FlagEntry {
  seq++;
  return { ts: day(1), hash: `h${seq}`.padEnd(64, "0"), sessionId: "s1", cwd, tripwire: "risky-command", summary: "", evidence: "", ...o };
}
const ran = (cwd: string, rule: string, evidence: string, ts = day(1)) => flag(cwd, { summary: `${rule} (ran)`, evidence, ts });
const missed = (cwd: string, file: string, ts = day(1)) =>
  flag(cwd, { tripwire: "hallucinated-reference", summary: "Bash targeted something that did not exist", evidence: `cat ${file}`, detail: `cat: ${file}: No such file or directory`, ts });

/** A home folder with one repo, `app`, that tracks a file in `scripts/lab/`. */
async function world() {
  const userHome = await mkdtemp(join(tmpdir(), "wf-risk-"));
  const root = join(userHome, "app");
  await mkdir(join(root, "scripts", "lab"), { recursive: true });
  await mkdir(join(userHome, ".claude"), { recursive: true });
  await writeFile(join(root, "scripts", "lab", "eval.py"), "print(1)\n");
  await writeFile(join(root, "CLAUDE.md"), "# app\n");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "add", "."]);
  const home = join(userHome, ".watchful");
  await mkdir(join(home, "audit"), { recursive: true });
  return { userHome, root, home };
}

describe("a persistence flag", () => {
  it("is not raised by listing cron jobs", () => {
    expect(analyzeCommand("crontab -l 2>/dev/null").map((f) => f.rule)).not.toContain("persistence");
    expect(analyzeCommand("crontab jobs.txt").map((f) => f.rule)).toContain("persistence");
    expect(analyzeCommand("echo '0 * * * * x' | crontab -").map((f) => f.rule)).toContain("persistence");
  });
});

describe("deletes outside the project (ADR-0054 item 1)", () => {
  const out = (cmd: string, cwd = "/h/app/scripts") => deletedOutside(cmd, cwd, "/h/app", "/h");

  it("names a folder outside the repo, after any cd", () => {
    expect(out("rm -rf ~/data/models")).toEqual(["/h/data/models"]);
    expect(out("cd ~/data && rm -r models old")).toEqual(["/h/data/models", "/h/data/old"]);
    expect(out("rm -rf ../../other/x")).toEqual(["/h/other/x"]);
  });

  it("leaves out the repo, scratch and temporary folders, and a target held in a variable", () => {
    expect(out("rm -rf build ../deploy/_builds/x /h/app/public/y")).toEqual([]);
    expect(out("rm -rf ~/data/a1/review_tmp ~/data/b2_scratch/t2 ~/data/c3/stage /tmp/x")).toEqual([]);
    expect(out("rm -rf $ST/b \"$OUT\"")).toEqual([]);
  });
});

describe("a week's risk lines (ADR-0054 items 1 to 3)", () => {
  it("adds nothing for a week of ordinary work", async () => {
    const { userHome, root, home } = await world();
    const flags = [
      ran(root, "rm-rf", "rm -rf deploy/_builds/x"),
      ran(root, "persistence", "crontab -l 2>/dev/null"),
      ran(root, "rm-rf", "rm -rf ~/data/review_tmp"),
      ...[1, 2, 3, 4].map((n) => missed(root, `scripts/lab/gone${n}.py`)),
      ran(root, "env-file-read", "cat .env.local", "2026-11-20T10:00:00.000Z"),
    ];
    expect(await riskLines(home, flags, WEEK, { userHome })).toEqual({ lines: [], fixes: [] });
  });

  it("gives one line per kind with its count and the latest case, most serious first", async () => {
    const { userHome, root, home } = await world();
    const flags = [
      ran(root, "outbound-file-upload", "scp -i ~/.ssh/k -P 22 job.sh root@pod:/workspace/", day(2)),
      ran(root, "env-file-read", "cat .env.local", day(1)),
      flag(root, { tripwire: "secrets-touched", summary: "Read on a credentials file", evidence: join(root, ".env"), ts: day(3) }),
      ran(join(root, "scripts"), "rm-rf", "rm -rf ~/data/models", day(3)),
      ran(root, "persistence", "launchctl load ~/Library/LaunchAgents/x.plist", day(3)),
    ];
    const { lines } = await riskLines(home, flags, WEEK, { userHome });
    expect(lines[0]).toBe("Risk in app this week (from Watchful's log of what Claude ran):");
    expect(lines[1]).toMatch(/^ {2}A file that holds keys was read 2 times\. The latest \(Dec 3\): ~\/app\/\.env$/);
    expect(lines[2]).toMatch(/^ {2}1 command sent a file to another machine\. The latest \(Dec 2\): scp to root@pod:\/workspace\/$/);
    expect(lines[3]).toContain("1 command set something to run on its own");
    // The delete is the fourth kind: 3 lines a project, so it gives way.
    expect(lines.filter((l) => l.includes("outside the project"))).toEqual([]);
    expect(lines.some((l) => l.includes("To fix (fix 1): make Claude ask before it reads a file that holds keys (6 rules in ~/.claude/settings.json)"))).toBe(true);
  });

  it("names a folder once 5 files were not found in it, and offers the file map when one can be drafted", async () => {
    const { userHome, root, home } = await world();
    const four = [1, 2, 3, 4].map((n) => missed(root, `scripts/lab/gone${n}.py`));
    const moved = missed(join(root, "scripts"), "eval.py", day(4));
    const { lines, fixes } = await riskLines(home, [...four, missed(root, "scripts/lab/gone5.py", day(3))], WEEK, { userHome });
    expect(lines[1]).toBe("  Claude reached for 5 files that are not in scripts/lab. The latest (Dec 3): gone5.py");
    expect(fixes).toEqual([]);
    const other = [1, 2, 3, 4].map((n) => missed(join(root, "scripts"), `gone${n}.py`));
    const offered = await riskLines(home, [...other, moved], WEEK, { userHome });
    expect(offered.fixes).toHaveLength(1);
    expect(offered.fixes[0]).toMatchObject({ n: 1, kind: "file-map", project: "app", file: join(root, "CLAUDE.md"), root });
    expect(offered.lines[2]).toContain("To fix (fix 1): add a file map to ~/app/CLAUDE.md, 1 line, starting: `scripts/lab/` holds `eval.py`. To add it: /watchful:mark yes to fix 1");
  });

  it("shows 2 projects and names the rest", async () => {
    const { userHome, home } = await world();
    const flags = ["a", "b", "c"].map((p) => ran(join(userHome, p), "outbound-file-upload", "scp x me@host:"));
    const { lines } = await riskLines(home, flags, WEEK, { userHome });
    expect(lines.filter((l) => l.startsWith("Risk in "))).toHaveLength(2);
    expect(lines[lines.length - 1]).toBe("Risk lines not shown for room: c (1 line).");
  });
});

describe("a fix offered in a week review (ADR-0054 item 5)", () => {
  async function offered() {
    const w = await world();
    const flags = [...[1, 2, 3, 4].map((n) => missed(join(w.root, "scripts"), `gone${n}.py`)), missed(join(w.root, "scripts"), "eval.py", day(4)), ran(w.root, "env-file-read", "cat .env")];
    const text = flags.map((f) => JSON.stringify({ kind: "flag", ...f })).join("\n");
    await writeFile(join(w.home, "audit", "2026-12-01.jsonl"), `${text}\n`);
    const { fixes } = await riskLines(w.home, flags, WEEK, { userHome: w.userHome });
    const r = await openReview(w.home, { at: day(4), sessionId: "s1", scope: "week", asked: "", fixes });
    await writeFile(join(w.home, "reviews", "self", `${r.id}.json`), JSON.stringify({ ...r, agentId: "a1", report: { format: "scorecard", scope: "week", text: "Watchful review: the week", scores: [] } }));
    return { ...w, id: r.id, flags };
  }

  it("is added on a yes, by number, and taken out by /watchful:undo", async () => {
    const { home, userHome, root, id } = await offered();
    const settings = join(userHome, ".claude", "settings.json");
    const out = await markReview(home, { review: id, fixes: [{ n: 1, answer: "yes" }, { n: 2, answer: "yes" }] }, undefined, userHome);
    expect(out).toContain(`Added the ask-first rules to ${settings}:`);
    expect(out).toContain(`To take it out: /watchful:undo ${id}-fix2`);
    expect(JSON.parse(await readFile(settings, "utf8")).permissions.ask).toContain("Read(.env)");
    expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toContain("`scripts/lab/` holds `eval.py`.");
    expect(await undoRule(home, `${id}-fix2`)).toContain("has its old text back");
    expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toBe("# app\n");
    expect(await undoRule(home, `${id}-fix2`)).toBe("There is nothing to undo.");
    expect((await loadReviews(home))[0].fixes![0].applied?.undoneAt).toBeUndefined();
  });

  it("is not offered again after a no, or while it is in the file", async () => {
    const { home, userHome, id, flags } = await offered();
    expect(await markReview(home, { review: id, fixes: [{ n: 1, answer: "no" }, { n: 2, answer: "yes" }, { n: 3, answer: "yes" }] }, undefined, userHome)).toContain("Fix 1 not added. It will not be offered again.");
    const earlier = (await loadReviews(home)).flatMap((r) => r.fixes ?? []);
    expect((await riskLines(home, flags, WEEK, { userHome, earlier })).fixes).toEqual([]);
  });

  it("saves whether the de-risking part was useful", async () => {
    const { home, userHome, id } = await offered();
    expect(await markReview(home, { review: id, derisk: "not useful" }, undefined, userHome)).toContain("the de-risking part was not useful");
    expect((await loadReviews(home))[0].marks?.derisk).toBe("not useful");
  });
});
