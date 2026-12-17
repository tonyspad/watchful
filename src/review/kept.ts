/**
 * Use counts for the skills Watchful had a hand in (ADR-0047): for each skill the user said yes to, the sessions
 * that loaded it since, and the prompts that asked for it in sessions where it never loaded. Pure counting over
 * the digests a week review already reads; no model. The blind pick judged a plan, so this is the check on
 * real use (ADR-0046 item 8).
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { SessionDigest } from "../digest/index.js";
import type { Offer } from "../offers/index.js";
import { contentWords, isAckWord, isNoise, isShort, matchesIdea, phrasedIn, skillWords } from "../routines/index.js";
import { plural } from "../util/text.js";
import { DAY_MS } from "../util/time.js";
import { inProject, LOOK_BACK_DAYS, shortDay } from "./changes.js";

export interface KeptSkill {
  name: string;
  /** The id of the offer the user said yes to. */
  offer: string;
  /** The installed SKILL.md. */
  file: string;
  /** The user's yes. */
  at: string;
  /** The project folder of a task skill; undefined for a skill in `~/.claude/skills/`, which every project loads. */
  project?: string;
  /** The routine's match words, for a skill that came from an offer. A skill asked for in the moment has none. */
  match: string[];
  /** The words of its name and description; undefined when the file is gone. */
  words?: Set<string>;
  /** The words of the phrases its description quotes as triggers ("commit and push to main"). */
  triggers: Set<string>;
}

/** A prompt of at most this many content words can be a bare ask ("deploy", "commit and push"). */
const BARE_ASK_WORDS = 4;

/** A prompt that asked for a kept skill in a session that never loaded it. */
export interface Miss { text: string; project: string; at?: string }

export interface SkillUse {
  skill: KeptSkill;
  /** Sessions the skill could have loaded in: ended since the yes, in its project. */
  sessions: number;
  usedIn: number;
  loads: number;
  lastUsed?: string;
  misses: Miss[];
  /** Sessions with at least one miss. */
  missedIn: number;
}

/** Where the installing session said the skill is: `offer answer <id> yes --note "<name> at <path>"`. */
const NOTE = /^(\S+) at (\S.*)$/;

/** The skills the user said yes to, oldest first, each read from the file it was installed to. */
export async function keptSkills(offers: Offer[], userHome = homedir()): Promise<KeptSkill[]> {
  const out: KeptSkill[] = [];
  for (const o of offers) {
    const note = NOTE.exec(o.answer?.note?.trim() ?? "");
    if (!o.skill || o.status !== "done" || o.answer?.reply !== "yes" || !note) continue;
    const path = note[2].replace(/^~(?=\/)/, userHome);
    const file = basename(path) === "SKILL.md" ? path : join(path, "SKILL.md");
    const text = await readFile(file, "utf8").catch(() => undefined);
    // A missing file was reported in one week review already: the skill was renamed or deleted, and saying so every
    // week would nag.
    if (text === undefined && o.fileGone) continue;
    const description = /^description:\s*(.+)$/m.exec(text ?? "")?.[1] ?? "";
    const root = file.split("/.claude/skills/")[0];
    out.push({
      name: note[1], offer: o.id, file, at: o.answer.at, match: o.skill.match,
      project: root === userHome || root === file ? undefined : root,
      words: text === undefined ? undefined : skillWords({ name: note[1], description }),
      triggers: new Set([...description.matchAll(/"([^"]+)"/g)].flatMap((m) => [...contentWords(m[1])])),
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** The earliest yes, so the caller knows how far back to read. */
export const earliestKept = (skills: KeptSkill[]): number | undefined =>
  (skills.length ? Date.parse(skills[0].at) : undefined);

/** A plugin's skill is recorded as `plugin:name`. */
const loadsOf = (d: SessionDigest, name: string): number =>
  Object.entries(d.skills).reduce((n, [k, v]) => (k === name || k.endsWith(`:${name}`) ? n + v : n), 0);

/** A bare ask: every content word is one of the skill's trigger words, and one of them names a task. */
function bareAsk(k: KeptSkill, text: string): boolean {
  const cw = [...contentWords(text)];
  return (
    cw.length > 0 && cw.length <= BARE_ASK_WORDS && cw.every((w) => k.triggers.has(w)) && cw.some((w) => !isAckWord(w))
  );
}

/**
 * Whether a typed prompt asks for the skill (ADR-0047 item 3): it starts the routine the skill was offered for,
 * it is a bare ask in the skill's trigger words, or it is phrased in the skill's description.
 */
function asksFor(k: KeptSkill, text: string): boolean {
  if (matchesIdea(text, k.match) || bareAsk(k, text)) return true;
  return Boolean(k.words) && isShort(text) && !isNoise(text) && phrasedIn(text, k.words!);
}

/** One kept skill over the sessions read: where it loaded, and where a prompt asked for it and it did not. */
export function skillUse(k: KeptSkill, sessions: SessionDigest[]): SkillUse {
  const at = Date.parse(k.at);
  const since = sessions.filter((d) => inProject(d, k.project) && Date.parse(d.end ?? d.start ?? "") >= at);
  const used = since.filter((d) => loadsOf(d, k.name) > 0);
  const misses: Miss[] = [];
  let missedIn = 0;
  for (const d of since) {
    if (loadsOf(d, k.name) > 0) continue;
    const asked = d.prompts.filter(
      (p) => p.kind === "typed" && Date.parse(p.at ?? d.end ?? "") >= at && asksFor(k, p.text),
    );
    if (asked.length) missedIn++;
    misses.push(...asked.map((p) => ({ text: p.text, project: d.project, at: p.at })));
  }
  return {
    skill: k, sessions: since.length, usedIn: used.length, loads: used.reduce((n, d) => n + loadsOf(d, k.name), 0),
    lastUsed: used.map((d) => d.end ?? "").sort().pop() || undefined, misses, missedIn,
  };
}

/**
 * The lines for one kept skill. A missed prompt is quoted in full: it is the user's own words. A skill kept
 * longer ago than a review reads back is counted over that window, and with no load in it gets the line that
 * says how to remove it.
 */
function useLines(u: SkillUse, now: number): string[] {
  const k = u.skill;
  const where = k.project ? `${basename(k.project)} only` : "every project";
  const head = `Skill kept since ${shortDay(k.at)}: ${k.name} (${where}).`;
  if (!k.words) {
    return [
      `${head} Its file is gone from ${dirname(k.file)}, ` +
        "so Watchful has stopped counting it and will not list it again.",
      "  If you renamed it, its loads still show under the new name in the week's skills. Nothing to do.",
    ];
  }
  const old = now - Date.parse(k.at) >= LOOK_BACK_DAYS * DAY_MS;
  const of = `${plural(u.sessions, "session")} ${old ? `in the last ${LOOK_BACK_DAYS} days` : "since"}`;
  const out = [
    `${head} ${
      u.usedIn ? `Loaded ${plural(u.loads, "time")}, in ${u.usedIn} of ${of}.` : `Not loaded in any of ${of}.`
    }`,
  ];
  if (u.misses.length) {
    const last = u.misses[u.misses.length - 1];
    const day = last.at ? `, ${shortDay(last.at)}` : "";
    const n = `${plural(u.misses.length, "prompt")} in ${plural(u.missedIn, "other session")}`;
    out.push(`  ${n} asked for it and it did not load. The latest (${last.project}${day}): "${last.text.trim()}"`);
  }
  if (old && !u.usedIn) out.push(`  To remove it, delete ${dirname(k.file)}.`);
  return out;
}

/** The lines a week review carries for the kept skills; empty when there are none. Nothing here is a question. */
export function skillLines(skills: KeptSkill[], sessions: SessionDigest[], now = new Date()): string[] {
  return skills.flatMap((k) => useLines(skillUse(k, sessions), now.getTime()));
}
