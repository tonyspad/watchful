/**
 * Parked offers (ADR-0042): a change the user approved in one project that belongs to another. Watchful keeps
 * it under ~/.watchful/offers/ and tells Claude about it in a session of that other project, once, at a moment
 * it applies (a command whose output matches the offer's `when`) or after a deadline. The user's answer is
 * saved; a no is never offered again. Nothing here changes the other project: Claude does, on a yes.
 *
 * A skill offer (ADR-0044) uses the same store: a routine the scan saw in the user's prompts, offered once at
 * the prompt that starts it, in a project where it was seen lately. Before a skill is installed the user makes
 * a blind pick with and without it (ADR-0046, `pick.ts`); the picks are saved on the offer. Every showing ends
 * with a saved answer (ADR-0053): the user's, "covered" when an installed skill already does the routine, or
 * "no reply" once a day has passed. The third showing is a plain yes or no, and the last.
 *
 * The week review's own offer (ADR-0051) is one entry here that comes back: `../review/offer.ts` says when it
 * is due, and this store shows it once per showing and keeps each reply.
 */
import { open } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { clip } from "../util/text.js";
import { DAY_MS } from "../util/time.js";
import {
  applies,
  DEADLINE_MS,
  dir,
  inFolder,
  isOpen,
  listOffers,
  MAX_SHOWN,
  modeOf,
  PARK_MAX_CHARS,
  projectOf,
  save,
  SKILL_MAX_SHOWN,
  slug,
  type Offer,
} from "./store.js";

// The folder's parts, by file: store.ts (what an offer is, read and write), skill.ts (skill offers),
// answer.ts (saving an answer), text.ts (what the user and Claude are shown), pick.ts (the blind pick).
// This file parks a change and decides which offer to show.
export {
  DEADLINE_MS,
  isOpen,
  listOffers,
  modeOf,
  NO_REPLY_MS,
  projectOf,
  readOffer,
  REVIEW_OFFER,
  REVIEW_STOP_AFTER,
  save,
  type Offer,
  type ConnectorUse,
  type Pick,
  type PickCase,
  type Reply,
  type ReviewMode,
  type ReviewSize,
} from "./store.js";
export { askSkill, parkSkillIdeas, SKILL_MIN_RECENT, skillMoment } from "./skill.js";
export { answerOffer } from "./answer.js";
export { connectorSeen, offerContext, offerMessage, pickTally, renderOffers } from "./text.js";

interface ParkInput {
  project: string;
  text: string;
  why: string;
  approvedAt?: string;
  when?: { command: string; output: string };
}

/**
 * Save a new offer. A pattern that is not a valid regular expression throws before anything is written. The id
 * is letters, digits and dashes only, because Claude is later given a command line that carries it.
 */
export async function park(home: string, p: ParkInput, now = new Date()): Promise<Offer> {
  if (p.when) {
    new RegExp(p.when.command);
    new RegExp(p.when.output);
  }
  const project = resolve(p.project);
  const text = clip(p.text, PARK_MAX_CHARS.text);
  const base = `${slug(basename(project)) || "project"}-${slug(text)}`;
  const taken = new Set((await listOffers(home)).map((o) => o.id));
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  const at = now.toISOString();
  const o: Offer = {
    schemaVersion: 1,
    id,
    project,
    text,
    why: clip(p.why, PARK_MAX_CHARS.why),
    approvedAt: p.approvedAt ?? at,
    parkedAt: at,
    when: p.when,
    status: "parked",
    shown: [],
  };
  await save(home, o);
  return o;
}

/** The id of an offer whose moment this command is: run in its project, and both patterns match. */
export async function momentFor(
  home: string,
  cwd: string | undefined,
  command: string,
  output: string,
): Promise<string | undefined> {
  for (const o of await listOffers(home)) {
    if (!isOpen(o) || !o.when || !inFolder(cwd, o.project)) continue;
    try {
      if (new RegExp(o.when.command).test(command) && new RegExp(o.when.output).test(output)) return o.id;
    } catch {
      /* a pattern edited by hand into something invalid never matches */
    }
  }
  return undefined;
}

/** Whether an offer may be shown now, and why. `momentId` is the offer whose moment this session just saw. */
function reasonToShow(o: Offer, now: number, momentId?: string): "moment" | "deadline" | undefined {
  const last = o.shown[o.shown.length - 1];
  // The week review's offer is shown whenever `reviewMoment` says it is due, until it is stopped.
  if (o.review) return o.id === momentId ? "deadline" : undefined;
  if (o.skill) {
    // A skill offer has no deadline: it is shown only when the routine starts, at most three times, a week
    // apart (a week after a "later" too).
    if (!isOpen(o) || o.id !== momentId || o.shown.length >= SKILL_MAX_SHOWN) return undefined;
    const waitFrom = o.status === "later" ? o.answer?.at : last?.at;
    return !waitFrom || now - Date.parse(waitFrom) >= DEADLINE_MS ? "moment" : undefined;
  }
  // A connector offer has no moment: it is shown at the next prompt in its project (ADR-0061 item 5).
  if (o.connectors && o.status === "parked") return "deadline";
  if (o.connectors && o.status === "later") {
    return o.answer && now - Date.parse(o.answer.at) >= DEADLINE_MS ? "deadline" : undefined;
  }
  switch (o.status) {
    case "parked":
      if (o.id === momentId) return "moment";
      return now - Date.parse(o.parkedAt) >= DEADLINE_MS ? "deadline" : undefined;
    case "offered":
      // No answer yet: one more showing after the deadline, then it stops.
      return o.shown.length < MAX_SHOWN && last && now - Date.parse(last.at) >= DEADLINE_MS ? "deadline" : undefined;
    case "later":
      // "Later" waits for the next moment, and for a day, so one bad afternoon does not ask twice.
      return o.id === momentId && o.answer && now - Date.parse(o.answer.at) >= DAY_MS ? "moment" : undefined;
    default:
      return undefined;
  }
}

/**
 * The offer to show at this prompt, already recorded as shown; undefined when there is none or another session
 * took it first. The claim is one exclusive file per showing, so sessions that start together show it once.
 */
export async function takeOffer(
  home: string,
  cwd: string | undefined,
  sessionId: string,
  momentId?: string,
  now = new Date(),
): Promise<Offer | undefined> {
  const offers = await listOffers(home);
  const here = projectOf(cwd);
  // One skill offer per project in 7 days, whichever routine it is for (ADR-0044 item 4).
  const skillShownLately = offers.some(
    (o) => o.skill && o.shown.some((s) => s.project === here && now.getTime() - Date.parse(s.at) < DEADLINE_MS),
  );
  for (const o of offers) {
    if (!applies(o, cwd) || (o.skill && skillShownLately)) continue;
    const reason = reasonToShow(o, now.getTime(), momentId);
    if (!reason) continue;
    try {
      await (await open(join(dir(home), `${o.id}.claim${o.shown.length}`), "wx")).close();
    } catch {
      continue;
    }
    // With the week review off, its weekly note carries the numbers and offers nothing (ADR-0058 item 2).
    const numbersOnly = o.review && modeOf(o) === "off" ? { numbersOnly: true as const } : {};
    o.shown.push({ at: now.toISOString(), sessionId, reason, ...(o.skill ? { project: here } : {}), ...numbersOnly });
    o.status = "offered";
    await save(home, o);
    return o;
  }
  return undefined;
}
