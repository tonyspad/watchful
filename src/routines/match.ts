/**
 * Matching a new prompt to a routine (ADR-0044 item 3): the words a routine's prompts share, the shape of a
 * pasted path, and whether a prompt the user just typed starts it.
 */
import { contentWords, isNoise, normalizePrompt, userWords } from "./words.js";

/** Content words with "here's" read as "here", so "here is the file" and "here's the file" share a word. */
export const coreWords = (t: string): Set<string> =>
  new Set([...contentWords(t)].filter((w) => w !== "pasted").map((w) => (w === "heres" ? "here" : w)));

/** Path-like text in a prompt; a shell-escaped space or bracket stays inside the path. */
export const PATH_RE = /(?:~|\/)(?:\\.|[^\s\\])+/g;

/** The kind of file a path names: its name up to the first number, without the extension ("labels_position"). */
export const fileKind = (path: string): string => {
  const name = path.split("/").pop() ?? "";
  return name.replace(/\.[A-Za-z0-9]+$/, "").replace(/[ _-]+\(?\d.*$/, "") || name;
};

/** A prompt with each pasted path shown as `<file>`, short enough to quote. */
export const withoutPaths = (t: string): string => t.replace(PATH_RE, "<file>");

/**
 * Core words plus the shape of each pasted path (`dir:downloads`, `ext:json`). Clustering drops paths, so "okay
 * here you go <file>" is the one word "here"; the folder and the file type are what tell that routine apart.
 */
export function matchWords(t: string): Set<string> {
  const out = coreWords(t);
  for (const p of userWords(t).match(PATH_RE) ?? []) {
    const ext = /\.([A-Za-z0-9]{1,5})$/.exec(p)?.[1];
    if (ext) out.add(`ext:${ext.toLowerCase()}`);
    const dir = /^(?:~|\/Users\/[^/]+|\/home\/[^/]+)\/([^/]+)\//.exec(p)?.[1];
    if (dir) out.add(`dir:${dir.toLowerCase()}`);
  }
  return out;
}

/** A prompt longer than this is a brief or a paste, not the short line that starts a routine. */
const MATCH_MAX_WORDS = 60;
/** The share of an idea's match words a prompt must carry (ADR-0044 item 3). */
const MATCH_SHARE = 0.6;

/** A prompt short enough to be the line that starts a routine. */
export const isShort = (prompt: string): boolean => normalizePrompt(prompt).split(" ").length <= MATCH_MAX_WORDS;

/** Whether a prompt the user just typed starts the routine these match words describe. */
export function matchesIdea(prompt: string, match: string[], share = MATCH_SHARE): boolean {
  if (match.length < 2 || isNoise(prompt) || !isShort(prompt)) return false;
  const w = matchWords(prompt);
  const hits = match.filter((m) => w.has(m)).length;
  return hits >= 2 && hits >= share * match.length;
}
