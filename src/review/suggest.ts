/**
 * The one skill suggestion every week review carries (ADR-0053 item 5), picked by counting, with no model:
 * create a skill for a routine with no skill that the week started in 2 or more sessions; else change a kept
 * skill that 2 or more of the week's prompts asked for and that did not load; else drop a kept skill that
 * nothing loaded in the days a review reads back; else one line saying there is none, and why.
 */
import { dirname } from "node:path";
import type { PromptDigest, SessionDigest } from "../digest/index.js";
import { isOpen, SKILL_MIN_RECENT, type Offer } from "../offers/index.js";
import { coveringSkill, installedSkills, matchesIdea, type ExistingSkill } from "../routines/index.js";
import { plural } from "../util/text.js";
import { DAY_MS } from "../util/time.js";
import { LOOK_BACK_DAYS, shortDay } from "./changes.js";
import type { SkillUse } from "./kept.js";

const HEAD = "Skill suggestion for this week";

/**
 * One prompt that looks like an ask for a kept skill is too little to act on: 2 of 2 such weeks were wrong
 * (2026-12-04).
 */
const MIN_MISSES = 2;

/** A prompt of the user's, quoted in full with where and when it was typed. */
const quote = (project: string, text: string, at?: string): string =>
  `The latest (${project}${at ? `, ${shortDay(at)}` : ""}): "${text.trim()}"`;

/**
 * A kept skill that `MIN_MISSES` prompts typed this week asked for in sessions where it never loaded: the one with the
 * most.
 */
function toChange(uses: SkillUse[], weekStart: number): string | undefined {
  const inWeek = uses
    .map((u) => ({ u, misses: u.misses.filter((m) => m.at && Date.parse(m.at) >= weekStart) }))
    .filter((x) => x.misses.length >= MIN_MISSES)
    .sort((a, b) => b.misses.length - a.misses.length);
  const [top] = inWeek;
  if (!top) return undefined;
  const last = top.misses[top.misses.length - 1];
  return [
    `${HEAD} (change): ${top.u.skill.name} did not load for ` +
      `${plural(top.misses.length, "prompt")} that asked for it this week.`,
    `${quote(last.project, last.text, last.at)}. ` +
      `The change: add those words to the description in ${top.u.skill.file}.`,
  ].join(" ");
}

interface Start { d: SessionDigest; p: PromptDigest }

/** The week's typed prompts that start an offer's routine and that no skill installed in their session handles. */
async function starts(
  o: Offer,
  week: SessionDigest[],
  skillsIn: (d: SessionDigest) => Promise<ExistingSkill[]>,
): Promise<Start[]> {
  const out: Start[] = [];
  for (const d of week) {
    for (const p of d.prompts) {
      if (p.kind !== "typed" || !matchesIdea(p.text, o.skill!.match)) continue;
      if (!coveringSkill(p.text, await skillsIn(d), d.project)) out.push({ d, p });
    }
  }
  return out;
}

/** The open skill offer whose routine the week started in the most sessions, when that is 2 or more. */
async function toCreate(offers: Offer[], week: SessionDigest[]): Promise<string | undefined> {
  const cache = new Map<string, Promise<ExistingSkill[]>>();
  const skillsIn = (d: SessionDigest) => {
    const key = d.cwd ?? "";
    if (!cache.has(key)) cache.set(key, installedSkills(d.cwd));
    return cache.get(key)!;
  };
  let best: { o: Offer; found: Start[]; sessions: number } | undefined;
  for (const o of offers) {
    if (!o.skill || !isOpen(o) || o.skill.match.length < 2) continue;
    const found = await starts(o, week, skillsIn);
    const sessions = new Set(found.map((f) => f.d.sessionId)).size;
    if (sessions >= SKILL_MIN_RECENT && sessions > (best?.sessions ?? 0)) best = { o, found, sessions };
  }
  if (!best) return undefined;
  const last = best.found[best.found.length - 1];
  return [
    `${HEAD} (create): a skill for the routine "${best.o.skill!.example}".`,
    `${plural(best.found.length, "prompt")} in ${plural(best.sessions, "session")} started it this week ` +
      "and no skill handled them.",
    `${quote(last.d.project, last.p.text, last.p.at)}. ` +
      "To make it: say yes when Watchful offers it, or type /watchful:skill right after doing it.",
  ].join(" ");
}

/** A kept skill, its file still there, that nothing loaded in the days a review reads back. */
function toDrop(uses: SkillUse[], now: number): string | undefined {
  const idle = uses.find((u) => u.skill.words && !u.usedIn && now - Date.parse(u.skill.at) >= LOOK_BACK_DAYS * DAY_MS);
  if (!idle) return undefined;
  const of = `${plural(idle.sessions, "session")} in the last ${LOOK_BACK_DAYS} days`;
  return (
    `${HEAD} (drop): ${idle.skill.name} was not loaded in any of ${of}. ` +
    `To remove it, delete ${dirname(idle.skill.file)}.`
  );
}

/** The suggestion line for the week's data points. Always one line. */
export async function skillSuggestion(
  offers: Offer[],
  uses: SkillUse[],
  week: SessionDigest[],
  weekStart: number,
  now: Date,
): Promise<string> {
  const found = (await toCreate(offers, week)) ?? toChange(uses, weekStart) ?? toDrop(uses, now.getTime());
  if (found) return found;
  const none =
    `no routine without a skill started in ${SKILL_MIN_RECENT} or more sessions, ` +
    `and no kept skill was asked for ${MIN_MISSES} times without loading`;
  return `${HEAD}: none. Counted over ${plural(week.length, "session")}: ${none}.`;
}
