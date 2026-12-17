/**
 * Routine detection (ADR-0008): find prompts, workflows, and artifacts that recur across sessions and
 * would scale as a skill. Mechanical, corpus-level, no model.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { outputTokens, type Session, callsInTurn } from "../model/session.js";
import { usd } from "../model/pricing.js";
import { HOME_PROJECT, repoName, sessionProject } from "../util/repo.js";
import { readJsonl } from "../util/fs.js";
import { clusterArtifacts, clusterPrompts, clusterWorkflows } from "./cluster.js";
import { existingSkills, matchExisting, projectSkills } from "./installed.js";
import type { ExistingSkill, Occurrence, SkillCandidate } from "./types.js";
import { isNoise } from "./words.js";

// The folder's parts, by file: words.ts (reading a prompt), match.ts (matching a prompt to a routine),
// cluster.ts (grouping what recurs), installed.ts (skills on disk). This file reads the prompts and runs them.
export { RECENT_DAYS, type ExistingSkill, type Occurrence, type SkillCandidate } from "./types.js";
export { asksForWork, contentWords, isAckWord, isNoise } from "./words.js";
export { fileKind, isShort, matchesIdea, matchWords, PATH_RE, withoutPaths } from "./match.js";
export { clusterPrompts, clusterWorkflows } from "./cluster.js";
export { coveringSkill, existingSkills, installedSkills, matchExisting, phrasedIn, skillWords } from "./installed.js";

/** Tool shape: name for most tools, name plus the first two words for Bash. */
export function toolShape(name: string, input: Record<string, unknown>): string {
  if (name === "Bash" && typeof input.command === "string") {
    const cmd = input.command.replace(/^\s*(cd\s+\S+\s*(&&|;)\s*)+/, "").trim();
    const first = cmd.split(/\s+/)[0] ?? "";
    if (/(^|\/)python3?(\.\d+)?$/.test(first)) return "Bash:python";
    const words = cmd.split(/\s+/).slice(0, 2).map((w) => w.split("/").pop()!.replace(/[^\w.:-]/g, "")).filter(Boolean);
    return `Bash:${words.join(" ")}`;
  }
  return name;
}

export interface HistoryPrompt { sessionId: string; project: string; text: string; timestamp?: string }

/**
 * Prompts from ~/.claude/history.jsonl: a longer horizon than the transcripts on disk, without tool or token
 * detail.
 */
export async function historyPrompts(
  path = process.env.WATCHFUL_CLAUDE_HISTORY ?? join(homedir(), ".claude", "history.jsonl"),
  cap = 500,
): Promise<HistoryPrompt[]> {
  const out: HistoryPrompt[] = [];
  for (const r of await readJsonl<
    { display?: string; project?: string; sessionId?: string; timestamp?: number } | null
  >(path)) {
    if (!r?.display || !r.sessionId) continue;
    const at = r.timestamp ? new Date(r.timestamp) : undefined;
    if (at && Number.isNaN(at.getTime())) continue;
    const project = repoName(r.project) ?? HOME_PROJECT;
    out.push({ sessionId: r.sessionId, project, text: String(r.display).slice(0, cap), timestamp: at?.toISOString() });
  }
  return out;
}

export function occurrences(sessions: Session[], history: HistoryPrompt[] = []): Occurrence[] {
  const out: Occurrence[] = [];
  const covered = new Set(sessions.map((s) => s.file.sessionId));
  for (const h of history) {
    if (covered.has(h.sessionId) || isNoise(h.text)) continue;
    out.push({
      sessionId: h.sessionId,
      project: h.project,
      timestamp: h.timestamp,
      text: h.text,
      tokens: 0,
      usd: 0,
      toolSeq: [],
    });
  }
  for (const s of sessions) {
    // A subagent's prompts are the brief Claude wrote for it, not a routine of the user's.
    if (s.file.isSubagent) continue;
    const project = sessionProject(s.cwd, s.file.projectSlug);
    for (let i = 0; i < s.prompts.length; i++) {
      const p = s.prompts[i];
      if (isNoise(p.text)) continue;
      const end = s.prompts[i + 1]?.turnIndex ?? s.turns.length;
      let tokens = 0;
      let dollars = 0;
      const toolSeq: string[] = [];
      let firstToolUseId: string | undefined;
      for (let t = p.turnIndex; t < end; t++) {
        const turn = s.turns[t];
        if (!turn) continue;
        const calls = callsInTurn(s, t);
        const res = Math.round(calls.reduce((a, c) => a + c.resultBytes, 0) / 4);
        tokens += outputTokens(turn) + res;
        dollars += usd({ output: outputTokens(turn), input: res }, turn.model);
        for (const c of calls) {
          toolSeq.push(toolShape(c.name, c.input));
          firstToolUseId ??= c.id;
        }
      }
      out.push({
        sessionId: s.file.sessionId,
        project,
        timestamp: p.timestamp,
        text: p.text,
        tokens,
        usd: dollars,
        toolSeq,
        firstToolUseId,
        promptIndex: i,
      });
    }
  }
  return out;
}

export async function detectSkillCandidates(
  sessions: Session[],
  skills?: ExistingSkill[],
  history?: HistoryPrompt[],
  now = Date.now(),
): Promise<SkillCandidate[]> {
  const occ = occurrences(sessions, history ?? (await historyPrompts()));
  const existing = skills ?? [...(await projectSkills(sessions)), ...(await existingSkills())];
  const all = [
    ...clusterPrompts(occ, 3, 2, 0.5, now, existing),
    ...clusterWorkflows(occ),
    ...clusterArtifacts(sessions),
  ];
  // A project skill is matched by what it handled lately (`clusterPrompts`), never by its words alone: its
  // words say nothing about a routine in another project.
  const anywhere = existing.filter((s) => !s.project);
  for (const c of all) c.existing = matchExisting(c, anywhere) ?? c.existing;
  const order = { prompt: 0, workflow: 1, artifact: 2 };
  return all.sort((a, b) => order[a.kind] - order[b.kind] || b.score - a.score);
}
