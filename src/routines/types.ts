/** The data routine detection passes around: one prompt seen, a routine found, a skill already on disk. */

export interface Occurrence {
  sessionId: string;
  project: string;
  timestamp?: string;
  text: string;
  tokens: number;
  usd: number;
  toolSeq: string[];
  firstToolUseId?: string;
  /** Index into its session's prompts; absent for prompts from history.jsonl. */
  promptIndex?: number;
}

export interface SkillCandidate {
  name: string;
  kind: "prompt" | "workflow" | "artifact";
  description: string;
  occurrences: number;
  sessions: number;
  projects: string[];
  tokensPerRun: number;
  tokensTotal: number;
  usdTotal: number;
  examples: string[];
  toolSequence: string[];
  existing?: string;
  score: number;
  evidence: { sessionId: string; toolUseId?: string; quote: string }[];
  /**
   * Prompt routines only: sessions and projects whose prompts matched it in the last RECENT_DAYS. A routine that
   * stopped is not offered (ADR-0044 item 2).
   */
  recent?: { sessions: number; projects: string[] };
  /**
   * Prompt routines only: the words its prompts share plus the shape of a pasted path; a new prompt is matched
   * against these.
   */
  match?: string[];
}

/** A routine counts as still in use when it was seen in this many days. */
export const RECENT_DAYS = 14;

export interface ExistingSkill {
  name: string;
  description: string;
  path: string;
  /** The repo a project skill lives in (`.claude/skills/` at its root); absent for one every project loads. */
  project?: string;
}
