/**
 * The model-fit note (ADR-0064): one line, shown once in a session, when every request so far was chat or
 * document work on a top model. It names the cheaper model and what to type. No model call: the rule reads
 * what each request did (./state.ts), never its wording.
 */
import { join } from "node:path";
import { CHEAPER, isTopTier, usd } from "../model/pricing.js";
import { readJsonOr, writeAtomic } from "../util/fs.js";
import { NEXT, note } from "../util/note.js";
import { isLight, type SessionState } from "./state.js";
import { FIT } from "./thresholds.js";

/** Effort levels the note calls high. */
const HIGH_EFFORT = new Set(["high", "xhigh", "max"]);

/** The request under way, once Claude has replied to it: at a prompt it counts as finished. */
const answered = (s: SessionState) => (s.fit?.cur && s.fit.cur.turns > 0 ? s.fit.cur : undefined);

/** Requests finished at this prompt. */
export const fitRequests = (s: SessionState): number => (s.fit?.jobs ?? 0) + (answered(s) ? 1 : 0);

/**
 * Whether the note is due at this prompt (ADR-0064 item 1): at least `FIT.jobs` requests, every one of them
 * light, all on a top model, and a switch that pays back. A prompt another note took does not lose this one:
 * the rule holds at the next prompt too.
 */
export function fitDue(s: SessionState): boolean {
  const f = s.fit;
  if (!f || s.modelNudge) return false;
  const open = answered(s);
  const done = fitRequests(s);
  if (done < FIT.jobs) return false;
  const light = (f.light ?? 0) + (open && isLight(open) ? 1 : 0);
  if (light !== done || !f.top || !isTopTier(s.model)) return false;
  // The cheaper model re-writes the whole context to its cache once. The saving so far, per request, has to
  // cover that within `FIT.paybackJobs` more requests.
  const switchCost = usd({ cacheWrite: s.lastContext ?? 0 }, CHEAPER.id);
  return ((f.cost - f.cheaper) / done) * FIT.paybackJobs >= switchCost;
}

/** `claude-fable-5-2` reads as `Fable`. */
const modelName = (model = ""): string => {
  const family = /fable|mythos|opus/.exec(model)?.[0] ?? "a top model";
  return family === "a top model" ? family : family[0]!.toUpperCase() + family.slice(1);
};

const money = (n: number): string => `$${n.toFixed(2)}`;

/** The note the user is shown (ADR-0064 item 5, layout ADR-0060 item 1). Effort is named only when known and high. */
export function fitMessage(s: SessionState): string {
  const high = s.effort !== undefined && HIGH_EFFORT.has(s.effort);
  const atEffort = high ? ` at ${s.effort} effort` : "";
  const f = s.fit ?? { cost: 0, cheaper: 0 };
  return note(
    `this session's ${fitRequests(s)} requests so far were chat and document work on ${modelName(s.model)}${atEffort}.`,
    ["Cost", `about ${money(f.cost)} so far at API prices; about ${money(f.cheaper)} on ${CHEAPER.name}.`],
    [NEXT, `type /model ${CHEAPER.alias}${high ? ", then /effort low," : ""} for work like this.`],
  );
}

/** Each showing of the note, newest last, and whether a cheaper model followed in that session. */
interface FitLog {
  shown: { sessionId: string; at: string; followed?: boolean }[];
  /** Set when `FIT.stopAfter` showings in a row were ignored: no showing before this time. */
  pausedUntil?: string;
}

const KEEP = 20;
const DAY_MS = 86_400_000;
const file = (home: string): string => join(home, "modelfit.json");

async function read(home: string): Promise<FitLog> {
  const log = await readJsonOr<Partial<FitLog>>(file(home), {});
  return { shown: Array.isArray(log.shown) ? log.shown : [], pausedUntil: log.pausedUntil };
}

/** Whether the note is paused: its last `FIT.stopAfter` showings were each ignored (ADR-0064 item 4). */
export async function fitPaused(home: string, now = new Date()): Promise<boolean> {
  const until = (await read(home)).pausedUntil;
  return until !== undefined && now.toISOString() < until;
}

/**
 * Record a showing. When it is the `FIT.stopAfter`th in a row with no switch since the last pause ended, the
 * note pauses for `FIT.pauseDays` days, then starts again with a fresh count.
 */
export async function recordFitShown(home: string, sessionId: string, now = new Date()): Promise<void> {
  const log = await read(home);
  log.shown = [...log.shown, { sessionId, at: now.toISOString() }].slice(-KEEP);
  const run = log.shown.filter((x) => x.at >= (log.pausedUntil ?? "")).slice(-FIT.stopAfter);
  if (run.length >= FIT.stopAfter && run.every((x) => !x.followed)) {
    log.pausedUntil = new Date(now.getTime() + FIT.pauseDays * DAY_MS).toISOString();
  }
  await writeAtomic(file(home), JSON.stringify(log));
}

/** A cheaper model ran after the note in this session: the note was followed, which lifts a pause it set. */
export async function recordFitFollowed(home: string, sessionId: string): Promise<void> {
  const log = await read(home);
  const entry = [...log.shown].reverse().find((x) => x.sessionId === sessionId);
  if (!entry || entry.followed) return;
  entry.followed = true;
  if (entry === log.shown[log.shown.length - 1]) delete log.pausedUntil;
  await writeAtomic(file(home), JSON.stringify(log));
}
