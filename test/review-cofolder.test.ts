import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestFile, type SessionDigest } from "../src/digest/index.js";
import { newTrace, type SharedTrace } from "../src/digest/trace.js";
import type { KeptSkill } from "../src/review/kept.js";
import { namesPaths, sharedFolders, sharedLines, type RepoCommit } from "../src/review/cofolder.js";

const at = (minute: number) => `2026-11-16T10:${String(minute).padStart(2, "0")}:00.000Z`;
const ms = (minute: number) => Date.parse(at(minute));
const SINCE = new Date("2026-11-11T00:00:00Z");
const ROOT = "/p/storefront";

/** A session in the shared folder that was at work from minute 0 to minute 50. */
function session(id: string, fill: (t: SharedTrace) => void = () => undefined, o: Partial<SessionDigest> = {}): SessionDigest {
  const trace = newTrace();
  fill(trace);
  return {
    sessionId: id, project: "storefront", cwd: ROOT, start: at(0), end: at(50), models: [], peakContext: 0, compactions: 0,
    skills: {}, subagents: [], flags: [], lastCheck: "none", interactive: true, trace, ...o,
    prompts: [{ kind: "typed", at: at(0), text: "go", seconds: 3000 }] as unknown as SessionDigest["prompts"],
  };
}

const commit = (sha: string, minute: number, subject: string, files: string[]): RepoCommit => ({ sha, at: ms(minute), subject, files });
const reader = (commits: RepoCommit[]) => async () => commits;
const SHIP = { name: "ship", words: new Set(["ship", "commit", "push"]) } as unknown as KeptSkill;

const SWEEP = "cart: totals on saved items";
const OWN = "facing: top nav first draft";

/** Session a writes two files and stages them; session b commits with no paths and carries them. */
function sweep(): SessionDigest[] {
  const a = session("aaaa", (t) => {
    t.wrote.set(`${ROOT}/scripts/cart.py`, [at(5), at(6)]);
    t.wrote.set(`${ROOT}/scripts/nav.py`, [at(7), at(7)]);
    t.named.set("cart.py", at(5)).set("nav.py", at(7));
    t.commits.push({ at: at(30), command: `git add scripts/cart.py && git commit -q -F - -- scripts/cart.py <<'MSG'\n${OWN}\nMSG`, skills: ["ship"] });
    t.sent = 2;
  });
  const b = session("bbbb", (t) => {
    t.named.set("totals.py", at(8));
    t.commits.push({ at: at(10), command: `git add scripts/totals.py && git commit -q -m "${SWEEP}"`, skills: [] });
  });
  return [a, b];
}

const LOG = [
  commit("bbb1111", 10, SWEEP, ["scripts/totals.py", "scripts/cart.py", "scripts/nav.py"]),
  commit("aaa2222", 30, OWN, ["scripts/cart.py"]),
  commit("ccc3333", 31, "made by hand, in no session", ["README.md"]),
];

describe("namesPaths (ADR-0048)", () => {
  it("is true only when paths follow -- on the commit itself", () => {
    expect(namesPaths("git add a.py && git commit -q -F - -- a.py b.py <<'MSG'\nx -- y\nMSG")).toBe(true);
    expect(namesPaths('git commit -q -m "one; two & three" -- a.py')).toBe(true);
    expect(namesPaths("git commit -q -F - \\\n  -- a.py")).toBe(true);
    expect(namesPaths('git add a.py && git commit -q -m "fix -- the thing"')).toBe(false);
    expect(namesPaths('git commit -q -m "x" && git log -- a.py')).toBe(false);
    expect(namesPaths("git commit -q -F - <<'MSG'\nfix -- a.py\nMSG")).toBe(false);
    expect(namesPaths("npm test")).toBe(false);
  });
});

describe("shared folders (ADR-0048)", () => {
  it("matches each commit to the session whose command holds its subject, and finds the carried files", async () => {
    const [f] = await sharedFolders(sweep(), SINCE, reader(LOG));
    expect(f.project).toBe("storefront");
    expect(f.made.map((m) => [m.commit.sha, m.by.sessionId, m.named, m.alongside, m.theirs])).toEqual([
      ["bbb1111", "bbbb", false, true, ["scripts/cart.py", "scripts/nav.py"]],
      ["aaa2222", "aaaa", true, true, []],
    ]);
    expect([f.sent, f.received]).toEqual([2, 0]);
  });

  it("does not flag a file the committing session named before the commit, or one written after it", async () => {
    const [a, b] = sweep();
    b.trace!.named.set("cart.py", at(9));
    a.trace!.wrote.set(`${ROOT}/scripts/nav.py`, [at(20), at(21)]);
    const [f] = await sharedFolders([a, b], SINCE, reader(LOG));
    expect(f.made[0].theirs).toEqual([]);
  });

  it("leaves out a folder with one session, and one where no commit was made beside another session", async () => {
    expect(await sharedFolders([sweep()[1]], SINCE, reader(LOG))).toEqual([]);
    const [a, b] = sweep();
    a.prompts = [];
    expect((await sharedFolders([a, b], SINCE, reader(LOG.slice(0, 1)))).length).toBe(0);
  });

  it("writes the count, the change and the messages, word for word", async () => {
    expect(await sharedLines(sweep(), SINCE, [SHIP], reader(LOG))).toEqual([
      "Sessions sharing storefront: 2 commits this week, 2 made while another session was active.",
      "  1 commit carried a file another session had edited. The latest: bbb1111 (Nov 16), 2 files.",
      "  Paths named on the commit: 1 of 2. None of those carried another session's file.",
      "  To change: name the paths on every commit here (git commit -- <paths>), so a commit holds only its own files." +
        " The ship skill was loaded before 1 of 2.",
      "  Messages between sessions: 2 sent, 0 received.",
    ]);
  });

  it("says nothing for a week where no commit carried another session's file", async () => {
    expect(await sharedLines(sweep(), SINCE, [SHIP], reader(LOG.slice(1)))).toEqual([]);
    expect(await sharedLines([], SINCE)).toEqual([]);
  });

  it("drops the change once 9 in 10 commits name their paths", async () => {
    const [a, b] = sweep();
    const log = [LOG[0]];
    for (let i = 0; i < 9; i++) {
      a.trace!.commits.push({ at: at(31 + i), command: `git commit -q -m "tidy number ${i} of the set" -- scripts/cart.py`, skills: [] });
      log.push(commit(`aaa000${i}`, 31 + i, `tidy number ${i} of the set`, ["scripts/cart.py"]));
    }
    const lines = await sharedLines([a, b], SINCE, [], reader(log));
    expect(lines[2]).toBe("  Paths named on the commit: 9 of 10. None of those carried another session's file.");
    expect(lines.some((l) => l.includes("To change"))).toBe(false);
  });
});

describe("the trace a digest keeps (ADR-0048)", () => {
  it("records commit commands, files named and written, and messages to other sessions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wf-shared-"));
    const base = (minute: number) => ({ timestamp: at(minute), cwd: ROOT, entrypoint: "cli" });
    const use = (minute: number, id: string, name: string, input: object) => ({
      type: "assistant", ...base(minute),
      message: { id: `m${id}`, model: "claude-test", content: [{ type: "tool_use", id, name, input }], usage: { input_tokens: 1, output_tokens: 1 } },
    });
    const COMMIT = 'git add scripts/cart.py && git commit -q -m "geom: first cut" -- scripts/cart.py';
    const records = [
      { type: "user", ...base(1), message: { role: "user", content: "go" } },
      use(2, "t1", "Skill", { skill: "ship" }),
      use(3, "t2", "Write", { file_path: `${ROOT}/scripts/cart.py`, content: "x" }),
      use(4, "t3", "Edit", { file_path: `${ROOT}/scripts/cart.py`, old_string: "x", new_string: "y" }),
      use(5, "t4", "Bash", { command: "python3 scripts/run.py --out reports/out.json" }),
      use(6, "t5", "SendMessage", { to: "other-session", message: "is that GPU job yours?" }),
      use(7, "t6", "SendMessage", { to: "a0123456789abcdef", message: "carry on" }),
      use(8, "t7", "Bash", { command: COMMIT }),
    ];
    const path = join(dir, "s1.jsonl");
    await writeFile(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const d = await digestFile({ path, projectSlug: "-p-storefront", sessionId: "s1", isSubagent: false, mtimeMs: ms(59) });
    const t = d.trace!;
    expect(t.commits).toEqual([{ at: at(8), command: COMMIT, skills: ["ship"] }]);
    expect(t.wrote.get(`${ROOT}/scripts/cart.py`)).toEqual([at(3), at(4)]);
    expect([t.named.get("cart.py"), t.named.get("run.py"), t.named.get("out.json")]).toEqual([at(3), at(5), at(5)]);
    expect(t.sent).toBe(1);
  });
});
