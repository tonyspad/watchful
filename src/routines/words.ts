/**
 * Reading a prompt as words: stripping pastes and harness text, telling noise (acknowledgements, shell lines,
 * notices the user never typed) from a request, and the content words left over.
 */
const STOP = new Set(
  ("the a an and or to of in on for with this that it is are be do let's lets ok okay yes no please can you i we " +
    "my me now then just also into from as at by up out go").split(" "),
);
const ACK_RE = /^(ok(ay)?|yes|yep|sure|no|nope|thanks|thank you|sorry|let'?s do( it| that| #?\d+)?|do it|go|go ahead|continue|proceed|what'?s going on( here)?\??|why\??|hmm|wait)[.! ]*$/i;

/** Strip pasted-content blocks and harness boilerplate that appear inside user turns. */
export function userWords(t: string): string {
  return t
    .replace(/<pasted_content[^>]*>[\s\S]*?<\/pasted_content[^>]*>/g, " pasted ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\[(Pasted text|Image)[^\]]*\]/g, " pasted ")
    .trim();
}

export function normalizePrompt(t: string): string {
  return userWords(t)
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/https?:\S+/g, " url ")
    .replace(/(~|\/)[\w./-]+/g, " path ")
    .replace(/\d+/g, " n ")
    .replace(/[^a-z ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A command the user ran themselves: a `!` line, or a bare CLI call ("claude remote-control --name x"). Nothing
 * for a skill to do.
 */
const SHELL_RE = /^!|^(claude|npm|npx|pnpm|yarn|bun|node|tsx|vercel|git|gh|python3?|pip|brew|docker|curl)\s+\S*\s*-/;

const ACK_VOCAB = new Set(
  ("go ahead yes yeah yep ok okay sure let lets do it continue proceed fine sounds good great cool nice thanks " +
    "thank that this one option number next please try again start run all both keep going right correct agreed " +
    "done perfect love what going here tell status update steps step now happening happened why how wait hmm")
    .split(" "),
);

/** A word that only acknowledges or steers ("run", "next", "what"); it names no task. */
export const isAckWord = (w: string): boolean => ACK_VOCAB.has(w);

/** Text the harness or another session put in the user's turn: notices and messages the user never typed. */
const FOREIGN_RE = /^\s*\[(SYSTEM NOTIFICATION|Cross-session idle notice)|another claude session sent a message|<(agent|cross-session)-message/i;

export function isNoise(t: string): boolean {
  if (FOREIGN_RE.test(t)) return true;
  const s = userWords(t);
  if (
    !s ||
    /^base directory for this skill/i.test(s) ||
    /^(pasted\s*)+$/i.test(s) ||
    /^this session is being continued/i.test(s)
  ) {
    return true;
  }
  if (SHELL_RE.test(s) || /^\[your previous response had no visible output/i.test(s)) return true;
  if (ACK_RE.test(s.replace(/^okay,?\s*/i, ""))) return true;
  const words = normalizePrompt(s).split(" ").filter(Boolean);
  if (words.length < 4 || words.length > 80) return true;
  // Short prompts made only of acknowledgment words ("ok let's go", "yeah go ahead with option n") are noise.
  const content = words.filter((w) => w.length >= 3 && !STOP.has(w) && w !== "path" && w !== "url" && w !== "pasted");
  return content.length === 0 || (words.length <= 8 && content.every((w) => ACK_VOCAB.has(w)));
}

/** Text another session or a paste put in the user's turn, not something the user asked for. */
const INJECTED_RE = /another claude session sent a message|<agent-message|^\s*(\[pasted text[^\]]*\]|\[image #\d+\]|<pasted_content)/i;
/**
 * A question or a wait ("how are we doing?", "what's next", "estimated time to complete", "let me know when it
 * finishes").
 */
const QUESTION_RE = /\?\s*$|^(ok(ay)?|so|and|great|but|yeah)?[\s,.]*(how|what|whats|what's|can|could|do|does|did|should|is|are|where|when|why|let me know|estimated time|eta)\b/i;
/** An error report ("getting internal server error", a pasted stack). Fixing a new bug each time is not a routine. */
const ERROR_RE = /\b(error|exception|traceback|failed|not found)\b/i;

/**
 * A cluster is a task a skill could do when most of its prompts ask for work. Most of a cluster being questions,
 * error reports, or pasted text means a conversation habit: on the first user's 30 days, 17 of 50 clusters, none
 * of them a task.
 */
export function asksForWork(texts: string[]): boolean {
  const notWork = texts.filter((t) => INJECTED_RE.test(t) || QUESTION_RE.test(t.trim()) || ERROR_RE.test(t)).length;
  return notWork * 2 < texts.length;
}

export function nameFor(texts: string[]): string {
  const freq = new Map<string, number>();
  for (const t of texts) for (const w of contentWords(t)) freq.set(w, (freq.get(w) ?? 0) + 1);
  const top = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([w]) => w);
  return top.join("-") || "recurring-prompt";
}

export function contentWords(t: string): Set<string> {
  return new Set(
    normalizePrompt(t).split(" ").filter((w) => w.length >= 3 && !STOP.has(w) && w !== "path" && w !== "url"),
  );
}
