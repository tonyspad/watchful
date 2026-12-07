/**
 * Skill offers (ADR-0044, ADR-0045, ADR-0053): parking the routines the scan found, saving "no reply" on a
 * showing left unanswered, a skill the user asked for themselves, and the prompt that starts a routine.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { coveringSkill, installedSkills, matchesIdea, RECENT_DAYS, withoutPaths, } from "../routines/index.js";
import { localDay } from "../util/time.js";
import { answerOffer } from "./answer.js";
import { applies, isOpen, listOffers, NO_REPLY, NO_REPLY_MS, projectOf, readOffer, save, SKILL_MAX_SHOWN, slug, } from "./store.js";
/**
 * A routine worth offering as a skill (ADR-0044 item 2): this many sessions in all, and this many in the last
 * RECENT_DAYS.
 */
const SKILL_MIN_SESSIONS = 5;
export const SKILL_MIN_RECENT = 2;
/** Open skill offers kept at once. */
const MAX_SKILL_OFFERS = 10;
/** Two ideas are one routine when half the match words of the smaller are in the other. */
const sameRoutine = (a, b) => a.length > 0 && b.length > 0 && a.filter((m) => b.includes(m)).length >= 0.5 * Math.min(a.length, b.length);
/** The newest `vN/SKILL.md` the archived skill lab saved under this name, if any. */
async function draftFor(home, name) {
    const dir = join(home, "skills", name, "versions");
    const versions = (await readdir(dir).catch(() => []))
        .filter((v) => /^v\d+$/.test(v))
        .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
    for (const v of versions) {
        const file = join(dir, v, "SKILL.md");
        if (await readFile(file).then(() => true, () => false))
            return file;
    }
    return undefined;
}
/**
 * Park the scan's offerable routines as skill offers. A routine already parked has its counts refreshed while
 * the offer is open; one answered never or built is not parked again. Returns the ids newly parked.
 */
export async function parkSkillIdeas(home, candidates, now = new Date()) {
    const offers = await settleSilence(home, now);
    const added = [];
    for (const c of candidates) {
        const recent = c.recent?.sessions ?? 0;
        if (c.kind !== "prompt" || !c.match || c.match.length < 2)
            continue;
        if (c.existing) {
            // A skill does the routine now: its open offer is closed, with the skill's name (ADR-0053 item 2).
            const stale = offers.find((o) => o.skill?.name === c.name && isOpen(o));
            if (stale) {
                await answerOffer(home, stale.id, "covered", c.existing, now);
                Object.assign(stale, await readOffer(home, stale.id));
            }
            continue;
        }
        if (c.sessions < SKILL_MIN_SESSIONS || recent < SKILL_MIN_RECENT)
            continue;
        const idea = {
            name: c.name, match: c.match, example: withoutPaths(c.examples[0] ?? ""),
            sessions: c.sessions, recentSessions: recent,
            projects: c.recent?.projects ?? [], scope: c.projects.length >= 3 ? "user" : "project",
        };
        const text = `Make a skill of a routine: "${idea.example.slice(0, 80)}"`;
        const why = `Started in ${idea.sessions} sessions, ${recent} of them in the last ${RECENT_DAYS} days. ` +
            "No skill covers it.";
        const known = offers.find((o) => o.skill && sameRoutine(o.skill.match, idea.match));
        if (known) {
            if (!isOpen(known) || known.skill.name !== idea.name)
                continue;
            Object.assign(known, {
                project: idea.projects.join(", "),
                why,
                skill: { ...known.skill, ...idea, match: known.skill.match },
            });
            await save(home, known);
            continue;
        }
        if (offers.filter((o) => o.skill && isOpen(o)).length >= MAX_SKILL_OFFERS)
            continue;
        const draft = await draftFor(home, c.name);
        const at = now.toISOString();
        const taken = new Set(offers.map((o) => o.id));
        let id = `skill-${slug(c.name)}`;
        for (let n = 2; taken.has(id); n++)
            id = `skill-${slug(c.name)}-${n}`;
        const o = {
            schemaVersion: 1,
            id,
            project: idea.projects.join(", "),
            text,
            why,
            approvedAt: at,
            parkedAt: at,
            status: "parked",
            shown: [],
            skill: { ...idea, ...(draft ? { draft } : {}) },
        };
        await save(home, o);
        offers.push(o);
        added.push(id);
    }
    return added;
}
/**
 * Save "no reply" on each skill offer shown over a day ago with no answer (ADR-0053 item 3): as a later, which
 * waits 7 days from the showing, or as a no after the last showing. Returns every offer, as now saved.
 */
async function settleSilence(home, now) {
    const offers = await listOffers(home);
    for (const o of offers) {
        const last = o.shown[o.shown.length - 1];
        if (!o.skill || o.status !== "offered" || !last || last.reason === "asked")
            continue;
        if (now.getTime() - Date.parse(last.at) < NO_REPLY_MS)
            continue;
        const dropped = o.shown.length >= SKILL_MAX_SHOWN;
        o.status = dropped ? "refused" : "later";
        o.answer = {
            at: last.at,
            reply: dropped ? "no" : "later",
            note: dropped ? `${NO_REPLY} to ${o.shown.length} showings` : NO_REPLY,
        };
        await save(home, o);
    }
    return offers;
}
/**
 * A skill the user asked for in the moment (ADR-0045): saved as a skill offer already taken up, so the answer
 * that follows the build is counted with the offers Watchful made. It has no match words and is never shown.
 */
export async function askSkill(home, cwd, sessionId, words, now = new Date()) {
    const at = now.toISOString();
    const project = projectOf(cwd);
    const said = words.replace(/\s+/g, " ").trim();
    const base = `skill-asked-${slug(said) || localDay(now)}`;
    const taken = new Set((await listOffers(home)).map((o) => o.id));
    let id = base;
    for (let n = 2; taken.has(id); n++)
        id = `${base}-${n}`;
    const o = {
        schemaVersion: 1, id, project,
        text: `A skill the user asked for: "${said.slice(0, 80) || "what was just done"}"`,
        why: `Asked for in a ${project} session.`,
        approvedAt: at, parkedAt: at, status: "offered", shown: [{ at, sessionId, reason: "asked" }],
        skill: {
            name: id, match: [], example: said, sessions: 1, recentSessions: 1, projects: [project], scope: "project",
        },
    };
    await save(home, o);
    return o;
}
/**
 * The id of an open skill offer whose routine this prompt starts, in a project it may be shown in. None when
 * a skill installed there already handles the prompt (ADR-0053 item 1); the skills are read only on a match.
 */
export async function skillMoment(home, cwd, prompt) {
    const hit = (await listOffers(home))
        .find((o) => o.skill && isOpen(o) && applies(o, cwd) && matchesIdea(prompt, o.skill.match));
    if (!hit || coveringSkill(prompt, await installedSkills(cwd), projectOf(cwd)))
        return undefined;
    return hit.id;
}
