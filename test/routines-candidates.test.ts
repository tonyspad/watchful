import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session, ToolCall } from "../src/model/session.js";
import { clusterPrompts, clusterWorkflows, coveringSkill, detectSkillCandidates, existingSkills, fileKind, isNoise, matchesIdea, matchWords, occurrences, toolShape, type Occurrence } from "../src/routines/index.js";

function sess(id: string, project: string, prompts: string[], seq: [string, Record<string, unknown>][]): Session {
  const toolCalls: ToolCall[] = seq.map(([name, input], i) => ({ id: `${id}-t${i}`, index: i, turnIndex: i, name, input, key: `${name}\u0000${JSON.stringify(input)}`, isError: false, resultText: "ok", resultBytes: 400 }));
  return {
    file: { path: "/x", projectSlug: `-Users-me-projects-${project}`, sessionId: id, isSubagent: false, mtimeMs: 0 },
    cwd: `/Users/me/projects/${project}`,
    firstPrompt: prompts[0] ?? "", prompts: prompts.map((text, i) => ({ turnIndex: i * seq.length, text })),
    turns: seq.map((_, i) => ({ index: i, texts: [], toolCallIds: [], usage: { output_tokens: 100 }, model: "claude-opus-5" })),
    toolCalls,
  };
}
const ship: [string, Record<string, unknown>][] = [["Bash", { command: "git add -A && git commit -m x" }], ["Bash", { command: "git push origin Alex" }], ["Bash", { command: "git log --oneline -1" }]];

describe("skill candidates", () => {
  it("normalizes noise and tool shapes", () => {
    expect(isNoise("let's do it")).toBe(true);
    expect(isNoise("[Pasted text #3 +34 lines]")).toBe(true);
    expect(isNoise("commit and push to Alex branch please")).toBe(false);
    expect(isNoise("ok let's go")).toBe(true);
    expect(isNoise("This session is being continued from a previous conversation that ran out of context")).toBe(true);
    expect(isNoise("yeah go ahead with option 2")).toBe(true);
    expect(toolShape("Bash", { command: ".venv/bin/python - <<'EOF'\nprint(1)\nEOF" })).toBe("Bash:python");
    expect(toolShape("Bash", { command: "cd /x && git push -f origin Alex" })).toBe("Bash:git push");
    expect(toolShape("Read", { file_path: "/a" })).toBe("Read");
  });
  it("clusters recurring prompts across sessions and excludes noise", () => {
    const sessions = [
      sess("s1", "ops-desk", ["commit and push to Alex"], ship),
      sess("s2", "task-board", ["okay commit and push to Alex branch"], ship),
      sess("s3", "ops-desk", ["commit this to alex"], ship),
      sess("s4", "task-board", ["let's do it", "what's going on"], ship),
      sess("s5", "task-board", ["write a totally unrelated report about the weather patterns"], ship),
    ];
    const occ = occurrences(sessions);
    expect(occ.map((o) => o.text)).not.toContain("let's do it");
    const c = clusterPrompts(occ);
    expect(c).toHaveLength(1);
    expect(c[0].occurrences).toBe(3);
    expect(c[0].sessions).toBe(3);
    expect(c[0].projects.sort()).toEqual(["ops-desk", "task-board"]);
    expect(c[0].name).toContain("alex");
    expect(c[0].tokensPerRun).toBeGreaterThan(0);
    expect(c[0].evidence[0].toolUseId).toBe("s1-t0");
    const w = clusterWorkflows(occ);
    expect(w[0].toolSequence).toEqual(["Bash:git add", "Bash:git push", "Bash:git log"]);
  });
  it("marks candidates covered by an existing skill and reads SKILL.md frontmatter", async () => {
    const root = await mkdtemp(join(tmpdir(), "wf-skills-"));
    await mkdir(join(root, "ship-to-alex"), { recursive: true });
    await writeFile(join(root, "ship-to-alex", "SKILL.md"), "---\nname: ship-to-alex\ndescription: Commit and push the current work to the Alex branch\n---\n");
    const skills = await existingSkills([root]);
    expect(skills[0].name).toBe("ship-to-alex");
    const sessions = [sess("s1", "a", ["commit and push to Alex"], ship), sess("s2", "b", ["commit and push to Alex"], ship), sess("s3", "a", ["commit and push to alex"], ship)];
    const cands = await detectSkillCandidates(sessions, skills, []);
    expect(cands.find((c) => c.kind === "prompt")?.existing).toBe("ship-to-alex");
  });

  it("drops what the user never typed: notices, other sessions' messages, a subagent's brief", () => {
    expect(isNoise("[SYSTEM NOTIFICATION - NOT USER INPUT] This is an automated background-task event")).toBe(true);
    expect(isNoise('[Cross-session idle notice] "batch-corrections", which you asked to be notified about, is idle')).toBe(true);
    expect(isNoise('Another Claude session sent a message: <cross-session-message from="uds:/tmp/x.sock">commit and push to Alex</cross-session-message>')).toBe(true);
    const brief = sess("a1", "storefront", ["commit and push to the Alex branch when the labels are in"], ship);
    brief.file.isSubagent = true;
    expect(occurrences([brief])).toEqual([]);
  });

  const LABELS = ["dir:downloads", "ext:json", "here", "json"];
  it("keeps the shape of a pasted path, and matches the short line that starts a routine", () => {
    expect([...matchWords("okay here you go /Users/me/Downloads/labels_position_2025_08_RED_ONE\\ \\(1\\).json")].sort()).toEqual(["dir:downloads", "ext:json", "here", "json"]);
    expect(matchesIdea("/Users/me/Downloads/calib_ref_2025_04_RED_TWO.json here are 15 files i have done", LABELS)).toBe(true);
    expect(matchesIdea("~/Downloads/ui_gap_review.json here is my review", LABELS)).toBe(true);
    expect(matchesIdea("here is the plan for the json parser in /Users/me/projects/x/src/parse.ts", LABELS)).toBe(false);
    expect(matchesIdea('Another Claude session sent a message: <agent-message from="a">here is /Users/me/Downloads/x.json</agent-message>', LABELS)).toBe(false);
    expect(matchesIdea(`here is /Users/me/Downloads/x.json ${"and a long brief about the work ".repeat(12)}`, LABELS)).toBe(false);
    expect(matchesIdea("okay here you go", ["here"])).toBe(false);
  });

  it("counts recent use with the matcher, so a new wording of the routine still counts", () => {
    const now = Date.parse("2026-11-16T12:00:00Z");
    const at = (days: number) => new Date(now - days * 86_400_000).toISOString();
    const o = (sessionId: string, text: string, days: number, project = "task-board"): Occurrence => ({ sessionId, project, timestamp: at(days), text, tokens: 0, usd: 0, toolSeq: [] });
    const old = ["s1", "s2", "s3", "s4"].map((id, i) => o(id, `okay here are the labels /Users/me/Downloads/labels_position_${i}.json`, 40 + i));
    const fresh = [o("s8", "/Users/me/Downloads/tone_check.json here's one. i'm onto the next", 3, "storefront"), o("s9", "something else entirely about the weather in this town", 2)];
    const [c] = clusterPrompts([...old, ...fresh], 3, 2, 0.5, now);
    expect(c.match).toEqual(["dir:downloads", "ext:json", "here", "labels"]);
    expect(c.recent).toEqual({ sessions: 1, projects: ["storefront"] });
    expect(clusterPrompts(old, 3, 2, 0.5, now)[0].recent).toEqual({ sessions: 0, projects: [] });
  });

  it("a start an installed skill handles is not a start with no skill (ADR-0053 item 1)", () => {
    const ingest = { name: "position-labels-ingest", description: "Ingest exports (labels_position_<batch>_dNN_*.json dropped from ~/Downloads).", path: "", project: "storefront" };
    const ship = { name: "ship", description: 'Commit and push. Use when the user says "commit and push to Alex".', path: "" };
    const file = "/Users/me/Downloads/labels_position_2026_01_BLUE_ONE\\ \\(2\\).json here you go";
    expect(fileKind("/Users/me/Downloads/labels_position_2026_01_BLUE_ONE\\ \\(2\\).json")).toBe("labels_position");
    expect(coveringSkill(file, [ship, ingest], "storefront")).toBe("position-labels-ingest");
    // A project skill covers nothing in another project, and another kind of file is not covered.
    expect(coveringSkill(file, [ship, ingest], "task-board")).toBeUndefined();
    expect(coveringSkill("/Users/me/Downloads/best_photo_HQ_2026-11-30.json here you go", [ship, ingest], "storefront")).toBeUndefined();
    expect(coveringSkill("commit and push to Alex", [ship, ingest], "watchful")).toBe("ship");
    // The words beside a pasted file do not tie it to a skill.
    expect(coveringSkill("/Users/me/Downloads/best_photo_HQ_2026-11-30.json commit and push to Alex", [ship], "storefront")).toBeUndefined();

    const now = Date.parse("2026-12-04T12:00:00Z");
    const at = (days: number) => new Date(now - days * 86_400_000).toISOString();
    const o = (sessionId: string, name: string, days: number): Occurrence =>
      ({ sessionId, project: "storefront", timestamp: at(days), text: `/Users/me/Downloads/${name}.json here are the labels`, tokens: 0, usd: 0, toolSeq: [] });
    const old = ["s1", "s2", "s3", "s4"].map((id, i) => o(id, `labels_position_${i}`, 40 + i));
    // 1 of 3 recent starts is the kind the skill handles: the routine stays open, counted without that one.
    const mixed = [o("s5", "labels_position_9", 3), o("s6", "best_photo_HQ_1", 2), o("s7", "layout_review_2", 1)];
    const [open] = clusterPrompts([...old, ...mixed], 3, 2, 0.5, now, [ingest]);
    expect(open.recent).toEqual({ sessions: 2, projects: ["storefront"] });
    expect(open.existing).toBeUndefined();
    // 2 of 3: the skill does the routine.
    const mostly = [o("s5", "labels_position_9", 3), o("s6", "labels_position_10", 2), o("s7", "layout_review_2", 1)];
    expect(clusterPrompts([...old, ...mostly], 3, 2, 0.5, now, [ingest])[0].existing).toBe("position-labels-ingest");
  });
});
