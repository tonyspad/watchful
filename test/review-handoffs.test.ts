import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestFile, type SessionDigest } from "../src/digest/index.js";
import { followed, noteLines, notesSince, type Note } from "../src/review/handoffs.js";

const at = (minute: number) => new Date(Date.parse("2026-12-01T10:00:00.000Z") + minute * 60_000).toISOString();
const note = (minute: number, sessionId = "s1"): Note => ({ at: Date.parse(at(minute)), sessionId });

/** A session whose one prompt was typed at minute 0 and answered for `minutes`. */
function session(o: Partial<SessionDigest> = {}, minutes = 2): SessionDigest {
  return {
    sessionId: "s1", project: "app", cwd: "/p/app", start: at(0), end: at(90), models: [], peakContext: 300_000,
    compactions: 0, skills: {}, subagents: [], flags: [], lastCheck: "none", interactive: true, handoffs: [], compacts: [],
    prompts: [{ kind: "typed", at: at(0), text: "next", seconds: minutes * 60 }] as unknown as SessionDigest["prompts"],
    ...o,
  };
}

describe("what followed a handoff note (ADR-0052)", () => {
  it("counts a handoff written within 15 minutes of the note, not before it and not later", () => {
    expect(followed(note(0), session({ handoffs: [at(13)] }))).toBe("handoff");
    expect(followed(note(0), session({ handoffs: [at(16)] }))).toBe("nothing");
    expect(followed(note(5), session({ handoffs: [at(4)] }))).toBe("nothing");
    expect(followed(note(0))).toBe("nothing");
  });

  it("counts a /compact the user typed within 15 minutes of the reply, and never an automatic one", () => {
    // The reply took 40 minutes; the /compact line is its last line, so the 15 minutes start there.
    expect(followed(note(0), session({ compacts: [{ at: at(50), typed: true }] }, 40))).toBe("compact");
    expect(followed(note(0), session({ compacts: [{ at: at(56), typed: true }] }, 40))).toBe("nothing");
    expect(followed(note(0), session({ compacts: [{ at: at(5), typed: false }] }))).toBe("nothing");
  });

  it("gives the week one line with every note counted, and says when there are too few to tell", () => {
    const sessions = [session({ handoffs: [at(3)], compacts: [{ at: at(70), typed: true }] })];
    const notes = [note(0), note(60), note(0, "gone")];
    expect(noteLines(notes, sessions)).toEqual([
      "Watchful gave its handoff note 3 times in 2 sessions (a session carrying 2.5 times a fresh one): 2 followed, " +
        "1 by a handoff written within 15 minutes and 1 by a /compact the user typed after the reply; 1 by neither. " +
        "The bar is 1 in 5 followed. Under 20 notes is too few to tell.",
    ]);
    expect(noteLines([], sessions)).toEqual([]);
    const many = Array.from({ length: 20 }, (_, i) => note(i * 0.05));
    expect(noteLines(many, [session({ handoffs: [at(1)] })])[0]).toContain("20 followed");
    expect(noteLines(many, [session({ handoffs: [at(1)] })])[0]).toContain("That is at or over the bar.");
    expect(noteLines(many, [session()])[0]).toContain("0 followed");
    expect(noteLines(many, [session()])[0]).toContain("That is under the bar.");
  });

  it("reads the notes from the audit log's day files, from the given moment on", async () => {
    const home = await mkdtemp(join(tmpdir(), "wf-notes-"));
    await mkdir(join(home, "audit"));
    const entry = (ts: string, kind = "handoff-recommended") => JSON.stringify({ ts, kind, sessionId: "s1" });
    await writeFile(join(home, "audit", "2026-11-30.jsonl"), [entry("2026-11-30T09:00:00.000Z"), entry("2026-11-30T23:00:00.000Z")].join("\n"));
    await writeFile(join(home, "audit", "2026-12-01.jsonl"), [entry(at(0)), entry(at(1), "flag")].join("\n"));
    const notes = await notesSince(home, Date.parse("2026-11-30T12:00:00Z"), new Date(at(600)));
    expect(notes.map((n) => new Date(n.at).toISOString())).toEqual(["2026-11-30T23:00:00.000Z", at(0)]);
  });

  it("the digest records when a handoff was written and whether a compaction was typed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wf-notes-t-"));
    const path = join(dir, "s1.jsonl");
    const use = (minute: number, id: string, name: string, input: unknown) => ({
      type: "assistant", timestamp: at(minute), message: { id, role: "assistant", content: [{ type: "tool_use", id: `t${id}`, name, input }] },
    });
    const boundary = (minute: number, trigger: string) => ({ type: "system", subtype: "compact_boundary", timestamp: at(minute), compactMetadata: { trigger, preTokens: 300_000 } });
    const records = [
      { type: "user", timestamp: at(0), message: { role: "user", content: "wrap up" } },
      use(1, "m1", "Skill", { skill: "handoff" }),
      use(2, "m2", "Edit", { file_path: "/m/memory/project_x.md" }),
      use(3, "m3", "Bash", { command: "cat .scratch/handoff-1.md" }),
      boundary(4, "auto"),
      boundary(9, "manual"),
    ];
    await writeFile(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const d = await digestFile({ path, projectSlug: "-p-app", sessionId: "s1", isSubagent: false, mtimeMs: 0 });
    expect(d.handoffs).toEqual([at(1)]);
    expect(d.compacts).toEqual([{ at: at(4), typed: false }, { at: at(9), typed: true }]);
  });
});
