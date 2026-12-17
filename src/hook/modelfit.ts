/**
 * The model-fit note (ADR-0062): one line, shown once in a session, when its first requests were all small jobs
 * on a top model. It names the cheaper model and what to type. No model call: the rule reads what each request
 * did (./state.ts), never its wording.
 */
import { join } from "node:path";
import { CHEAPER, isTopTier } from "../model/pricing.js";
import { readJsonOr, writeAtomic } from "../util/fs.js";
import { NEXT, note } from "../util/note.js";
import { isSimple, type SessionState } from "./state.js";
import { FIT } from "./thresholds.js";

/** Effort levels the note calls high. */
const HIGH_EFFORT = new Set(["high", "xhigh", "max"]);

/**
 * Whether the note is due at this prompt (ADR-0062 item 1). The request before this prompt counts as finished:
 * Claude has stopped. One prompt of slack, so a prompt another note took does not lose this one.
 */
export function fitDue(s: SessionState): boolean {
  const f = s.fit;
  if (!f || s.modelNudge) return false;
  const open = f.cur && f.cur.turns > 0 ? f.cur : undefined;
  const done = f.jobs + (open ? 1 : 0);
  if (done < FIT.jobs || done > FIT.jobs + 1) return false;
  const simple = f.simple + (open && f.jobs < FIT.jobs && isSimple(open) ? 1 : 0);
  return simple === FIT.jobs && f.top && isTopTier(s.model) && (s.lastContext ?? 0) < FIT.maxContext;
}

/** `claude-fable-5-2` reads as `Fable`. */
const modelName = (model = ""): string => {
  const family = /fable|mythos|opus/.exec(model)?.[0] ?? "a top model";
  return family === "a top model" ? family : family[0]!.toUpperCase() + family.slice(1);
};

const money = (n: number): string => `$${n.toFixed(2)}`;

/** The note the user is shown (ADR-0062 item 3, layout ADR-0060 item 1). Effort is named only when known and high. */
export function fitMessage(s: SessionState): string {
  const high = s.effort !== undefined && HIGH_EFFORT.has(s.effort);
  const atEffort = high ? ` at ${s.effort} effort` : "";
  const f = s.fit ?? { cost: 0, cheaper: 0 };
  return note(
    `this session's first ${FIT.jobs} requests were small jobs on ${modelName(s.model)}${atEffort}.`,
    ["Cost", `about ${money(f.cost)} so far at API prices; about ${money(f.cheaper)} on ${CHEAPER.name}.`],
    [NEXT, `type /model ${CHEAPER.alias}${high ? ", then /effort low," : ""} for small jobs like these.`],
  );
}

/** Each showing of the note, newest last, and whether a cheaper model followed in that session. */
interface FitLog {
  shown: { sessionId: string; at: string; followed?: boolean }[];
}

const KEEP = 20;
const file = (home: string): string => join(home, "modelfit.json");

async function read(home: string): Promise<FitLog> {
  const log = await readJsonOr<Partial<FitLog>>(file(home), {});
  return { shown: Array.isArray(log.shown) ? log.shown : [] };
}

/** Whether the note has stopped for good: its last `FIT.stopAfter` showings were each ignored (ADR-0062 item 4). */
export async function fitStopped(home: string): Promise<boolean> {
  const last = (await read(home)).shown.slice(-FIT.stopAfter);
  return last.length >= FIT.stopAfter && last.every((x) => !x.followed);
}

export async function recordFitShown(home: string, sessionId: string, now = new Date()): Promise<void> {
  const log = await read(home);
  log.shown = [...log.shown, { sessionId, at: now.toISOString() }].slice(-KEEP);
  await writeAtomic(file(home), JSON.stringify(log));
}

/** A cheaper model ran after the note in this session: the note was followed. */
export async function recordFitFollowed(home: string, sessionId: string): Promise<void> {
  const log = await read(home);
  const entry = [...log.shown].reverse().find((x) => x.sessionId === sessionId);
  if (!entry || entry.followed) return;
  entry.followed = true;
  await writeAtomic(file(home), JSON.stringify(log));
}
