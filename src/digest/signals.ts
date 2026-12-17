/**
 * Outcome facts a reviewer needs to score "verified" (ADR-0041 items 1, 4): did a test, typecheck or build run,
 * and did it fail. Pure text rules, no model. Sized on 40 sessions (2026-11-15): 84 of 84 check commands were
 * piped, so a failure is read from the output text. The first user marked 20 fired moments the same day: a failed
 * check is ordinary work, and so is code changed with no check after it. What matters is a check left failing
 * with no reason or plan given, which only a reader of Claude's closing message can judge.
 */
import { canonicalize } from "../analysis/command.js";

const CHECK =
  /\b(npm\s+(run\s+)?(test\S*|check|typecheck|build|lint)\b|npx\s+(vitest|tsc|jest|eslint|next\s+build)\b|(pnpm|yarn|bun)\s+(run\s+)?(test|check|typecheck|build|lint)\b|\bvitest\b|\btsc\b|\bpytest\b|python3?\s+-m\s+(pytest|unittest)\b|\bjest\b|next\s+build\b|cargo\s+(test|build|check)\b|go\s+(test|build|vet)\b)/;

/** The line of a check's output that says it failed. */
const FAILED =
  /(Tests?\s+[1-9]\d* failed[^\n]*|Test Files\s+[1-9]\d* failed[^\n]*|[^\n]*\b[1-9]\d* failing\b[^\n]*|[^\n]*error TS\d+[^\n]*|Failed to compile[^\n]*|Type error:[^\n]*|=+ [1-9]\d* failed[^\n]*)/;

/** True for a shell command that runs a test, typecheck, lint or build. */
export const isCheck = (command: string): boolean => CHECK.test(canonicalize(command));

/** The line that says a check failed; undefined when it passed. */
export function checkFailure(resultText: string, isError: boolean): string | undefined {
  const line = FAILED.exec(resultText)?.[0].replace(/\s+/g, " ").trim();
  return line ?? (isError ? "the command exited with an error" : undefined);
}

/** `git commit`, with or without `-C <dir>`. */
export const COMMIT = /\bgit\s+(-C\s+\S+\s+)?commit\b/;
export const isCommit = (command: string): boolean => COMMIT.test(canonicalize(command));
export const isPush = (command: string): boolean => /\bgit\s+(-C\s+\S+\s+)?push\b/.test(canonicalize(command));
