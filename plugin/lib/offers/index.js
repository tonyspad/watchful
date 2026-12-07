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
import { open, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { coveringSkill, installedSkills, matchesIdea, RECENT_DAYS, withoutPaths } from "../routines/index.js";
import { readDirJson, readJsonOr, writeAtomic } from "../util/fs.js";
import { HOME_PROJECT, repoName } from "../util/repo.js";
import { plural } from "../util/text.js";
import { DAY_MS, localDay } from "../util/time.js";
/** A parked offer that no moment has surfaced is shown after this long, at the next prompt in its project. */
export const DEADLINE_MS = 7 * DAY_MS;
/** An offer that got no answer is shown this many times in all, `DEADLINE_MS` apart, then it stops. */
const MAX_SHOWN = 2;
/** A skill offer is shown this many times: twice as now, later or never, then once as a plain yes or no (ADR-0053 item 4). */
const SKILL_MAX_SHOWN = 3;
/** A showing of a skill offer with no saved answer after this long is saved as no reply (ADR-0053 item 3). */
export const NO_REPLY_MS = DAY_MS;
const NO_REPLY = "no reply";
/** The week review's setting. An offer the old stop rule ended reads as off. */
export const modeOf = (o) => o?.mode ?? (o?.status === "refused" ? "off" : "ask");
/** The id of the week review's offer, and how many showings in a row with no review after end it (ADR-0051). */
export const REVIEW_OFFER = "week-review";
export const REVIEW_STOP_AFTER = 3;
/** A routine worth offering as a skill (ADR-0044 item 2): this many sessions in all, and this many in the last RECENT_DAYS. */
const SKILL_MIN_SESSIONS = 5;
export const SKILL_MIN_RECENT = 2;
/** Open skill offers kept at once. */
const MAX_SKILL_OFFERS = 10;
const dir = (home) => join(home, "offers");
const file = (home, id) => join(dir(home), `${id}.json`);
export async function listOffers(home) {
    return (await readDirJson(dir(home))).filter((o) => o && typeof o.id === "string" && Array.isArray(o.shown));
}
/** One offer by id; undefined when there is none. */
export async function readOffer(home, id) {
    return readJsonOr(file(home, id), undefined);
}
export async function save(home, o) {
    await writeAtomic(file(home, o.id), `${JSON.stringify(o, null, 2)}\n`);
}
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
/** Save a new offer. A pattern that is not a valid regular expression throws before anything is written. */
export async function park(home, p, now = new Date()) {
    if (p.when) {
        new RegExp(p.when.command);
        new RegExp(p.when.output);
    }
    const project = resolve(p.project);
    const base = `${project.split("/").pop()}-${slug(p.text)}`;
    const taken = new Set((await listOffers(home)).map((o) => o.id));
    let id = base;
    for (let n = 2; taken.has(id); n++)
        id = `${base}-${n}`;
    const at = now.toISOString();
    const o = { schemaVersion: 1, id, project, text: p.text, why: p.why, approvedAt: p.approvedAt ?? at, parkedAt: at, when: p.when, status: "parked", shown: [] };
    await save(home, o);
    return o;
}
const inFolder = (cwd, folder) => Boolean(cwd) && (cwd === folder || cwd.startsWith(`${folder}/`));
/** Whether an offer still waits for an answer. */
export const isOpen = (o) => o.status === "parked" || o.status === "offered" || o.status === "later";
export const projectOf = (cwd) => repoName(cwd) ?? HOME_PROJECT;
/** Whether a session in `cwd` is somewhere this offer may be shown. */
function applies(o, cwd) {
    if (o.review)
        return true;
    return o.skill ? o.skill.scope === "user" || o.skill.projects.includes(projectOf(cwd)) : inFolder(cwd, o.project);
}
/** Two ideas are one routine when half the match words of the smaller are in the other. */
const sameRoutine = (a, b) => a.length > 0 && b.length > 0 && a.filter((m) => b.includes(m)).length >= 0.5 * Math.min(a.length, b.length);
/** The newest `vN/SKILL.md` the archived skill lab saved under this name, if any. */
async function draftFor(home, name) {
    const dir = join(home, "skills", name, "versions");
    const versions = (await readdir(dir).catch(() => [])).filter((v) => /^v\d+$/.test(v)).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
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
            name: c.name, match: c.match, example: withoutPaths(c.examples[0] ?? ""), sessions: c.sessions, recentSessions: recent,
            projects: c.recent?.projects ?? [], scope: c.projects.length >= 3 ? "user" : "project",
        };
        const text = `Make a skill of a routine: "${idea.example.slice(0, 80)}"`;
        const why = `Started in ${idea.sessions} sessions, ${recent} of them in the last ${RECENT_DAYS} days. No skill covers it.`;
        const known = offers.find((o) => o.skill && sameRoutine(o.skill.match, idea.match));
        if (known) {
            if (!isOpen(known) || known.skill.name !== idea.name)
                continue;
            Object.assign(known, { project: idea.projects.join(", "), why, skill: { ...known.skill, ...idea, match: known.skill.match } });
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
        const o = { schemaVersion: 1, id, project: idea.projects.join(", "), text, why, approvedAt: at, parkedAt: at, status: "parked", shown: [], skill: { ...idea, ...(draft ? { draft } : {}) } };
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
        o.answer = { at: last.at, reply: dropped ? "no" : "later", note: dropped ? `${NO_REPLY} to ${o.shown.length} showings` : NO_REPLY };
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
        schemaVersion: 1, id, project, text: `A skill the user asked for: "${said.slice(0, 80) || "what was just done"}"`, why: `Asked for in a ${project} session.`,
        approvedAt: at, parkedAt: at, status: "offered", shown: [{ at, sessionId, reason: "asked" }],
        skill: { name: id, match: [], example: said, sessions: 1, recentSessions: 1, projects: [project], scope: "project" },
    };
    await save(home, o);
    return o;
}
/**
 * The id of an open skill offer whose routine this prompt starts, in a project it may be shown in. None when
 * a skill installed there already handles the prompt (ADR-0053 item 1); the skills are read only on a match.
 */
export async function skillMoment(home, cwd, prompt) {
    const hit = (await listOffers(home)).find((o) => o.skill && isOpen(o) && applies(o, cwd) && matchesIdea(prompt, o.skill.match));
    if (!hit || coveringSkill(prompt, await installedSkills(cwd), projectOf(cwd)))
        return undefined;
    return hit.id;
}
/** The id of an offer whose moment this command is: run in its project, and both patterns match. */
export async function momentFor(home, cwd, command, output) {
    for (const o of await listOffers(home)) {
        if (!isOpen(o) || !o.when || !inFolder(cwd, o.project))
            continue;
        try {
            if (new RegExp(o.when.command).test(command) && new RegExp(o.when.output).test(output))
                return o.id;
        }
        catch {
            /* a pattern edited by hand into something invalid never matches */
        }
    }
    return undefined;
}
/** Whether an offer may be shown now, and why. `momentId` is the offer whose moment this session just saw. */
function reasonToShow(o, now, momentId) {
    const last = o.shown[o.shown.length - 1];
    // The week review's offer is shown whenever `reviewMoment` says it is due, until it is stopped.
    if (o.review)
        return o.id === momentId ? "deadline" : undefined;
    if (o.skill) {
        // A skill offer has no deadline: it is shown only when the routine starts, at most three times, a week
        // apart (a week after a "later" too).
        if (!isOpen(o) || o.id !== momentId || o.shown.length >= SKILL_MAX_SHOWN)
            return undefined;
        const waitFrom = o.status === "later" ? o.answer?.at : last?.at;
        return !waitFrom || now - Date.parse(waitFrom) >= DEADLINE_MS ? "moment" : undefined;
    }
    switch (o.status) {
        case "parked":
            if (o.id === momentId)
                return "moment";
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
export async function takeOffer(home, cwd, sessionId, momentId, now = new Date()) {
    const offers = await listOffers(home);
    const here = projectOf(cwd);
    // One skill offer per project in 7 days, whichever routine it is for (ADR-0044 item 4).
    const skillShownLately = offers.some((o) => o.skill && o.shown.some((s) => s.project === here && now.getTime() - Date.parse(s.at) < DEADLINE_MS));
    for (const o of offers) {
        if (!applies(o, cwd) || (o.skill && skillShownLately))
            continue;
        const reason = reasonToShow(o, now.getTime(), momentId);
        if (!reason)
            continue;
        try {
            await (await open(join(dir(home), `${o.id}.claim${o.shown.length}`), "wx")).close();
        }
        catch {
            continue;
        }
        // With the week review off, its weekly note carries the numbers and offers nothing (ADR-0058 item 2).
        const numbersOnly = o.review && modeOf(o) === "off" ? { numbersOnly: true } : {};
        o.shown.push({ at: now.toISOString(), sessionId, reason, ...(o.skill ? { project: here } : {}), ...numbersOnly });
        o.status = "offered";
        await save(home, o);
        return o;
    }
    return undefined;
}
/**
 * The line the hook shows the user itself, at no token cost (ADR-0058 item 1). The week review's note is built
 * in `review/offer.ts`, from the week's numbers.
 */
export function offerMessage(o) {
    if (o.skill) {
        return `Watchful: you have started a routine in ${plural(o.skill.sessions, "session")} and it has no skill (e.g. "${o.skill.example.slice(0, 40)}"). Claude will offer one after this reply.`;
    }
    return `Watchful: a change you approved for this project on ${localDay(new Date(o.approvedAt))} is waiting. Claude will ask about it after this reply.`;
}
/** What Claude is told. `bin` is the launcher as Claude's shell must call it. The week review's note is in `review/offer.ts`. */
export function offerContext(o, bin) {
    if (o.skill) {
        const k = o.skill;
        const where = k.scope === "user" ? "every project (~/.claude/skills/)" : "this project (.claude/skills/)";
        // The draft's path stays out of the note: it is long, and only needed on a yes. `offer list` prints it.
        const seen = `Watchful: a routine of the user's has no skill: ${k.sessions} sessions (${k.recentSessions} in the last ${RECENT_DAYS} days)`;
        const eg = `e.g. "${k.example.slice(0, 40)}"`;
        const first = 'Do their request first. Then, in its own short paragraph starting "Watchful:",';
        const start = `run and follow (blind pick before install): ${bin} pick start ${o.id}`;
        // The last showing (ADR-0053 item 4): one plain question, and silence is a no.
        if (o.shown.length >= SKILL_MAX_SHOWN) {
            return [
                `${seen}, ${eg}. Offered ${o.shown.length - 1} times, no answer.`,
                `${first} ask once: make a skill for it in ${where}, yes or no?`,
                `On yes, ${start}`,
                `On no, or no answer in their next message, same command: offer answer ${o.id} no`,
            ].join("\n");
        }
        return [
            `${seen}, ${eg}.`,
            `${first} offer a skill for it in ${where}: now, later, or never?`,
            `On now, ${start}`,
            `Else, same command: offer answer ${o.id} later|no|covered`,
            '(covered: a skill already does this, add --note "<skill>". later: their next message gives no answer.)',
        ].join("\n");
    }
    return [
        `Watchful: a change the user approved for this project on ${localDay(new Date(o.approvedAt))}, in a session of another project, is waiting.`,
        `The change: ${o.text}`,
        `Why: ${o.why}`,
        "Finish what the user just asked first. Then tell them about it in two short lines (the change, and why) and ask: now, later, or never?",
        "Before changing anything, check whether it is still needed; the code may have changed since it was approved.",
        `Record the answer with: ${bin} offer answer ${o.id} yes|no|later`,
        `(yes once the change is made; add --note "<what you found>" if it was already done or only part was needed).`,
    ].join("\n");
}
/** Save the user's answer. Returns the line to show. */
export async function answerOffer(home, id, reply, note, now = new Date()) {
    const o = await readOffer(home, id);
    if (!o)
        return `No offer has the id ${id}. Run: watchful offer list`;
    if (o.review) {
        const last = o.shown[o.shown.length - 1];
        if (last)
            last.reply = reply;
        await save(home, o);
        if (reply === "yes")
            return "Saved: yes. Run the week review now.";
        return `Saved: ${reply}. Offered again in 7 days at the earliest; ${REVIEW_STOP_AFTER} offers in a row with no review turn it off. To turn it off now: /watchful:week off`;
    }
    o.answer = { at: now.toISOString(), reply, ...(note ? { note } : {}) };
    switch (reply) {
        case "yes":
            o.status = "done";
            break;
        case "no":
            o.status = "refused";
            break;
        case "later":
            o.status = "later";
            break;
        case "covered":
            o.status = "covered";
            break;
    }
    await save(home, o);
    if (reply === "covered")
        return `Saved: covered${note ? ` by ${note}` : " by a skill"}. It will not be offered again.`;
    if (o.shown[0]?.reason === "asked" && reply !== "later")
        return reply === "yes" ? "Saved: the skill you asked for is built." : "Saved: dropped.";
    if (reply === "yes")
        return "Saved: done. It will not be offered again.";
    if (reply === "no")
        return "Saved: refused. It will not be offered again.";
    if (o.skill)
        return "Saved: later. It waits 7 days, then for the next time the routine starts.";
    return o.when ? "Saved: later. It waits for the next time it applies." : "Saved: later. Run this again with yes or no when you decide.";
}
/** One offer's state in plain words. */
function stateOf(o) {
    const day = (iso) => localDay(new Date(iso));
    const shown = o.shown.length ? `shown ${o.shown.map((s) => day(s.at)).join(" and ")}` : "not shown yet";
    if (o.review) {
        const when = "at a session's first prompt when 7 days pass with no week review";
        if (modeOf(o) === "off")
            return `off${o.answer?.note ? ` (${o.answer.note})` : ""}; the week's numbers still show ${when}; ${shown}`;
        return `${modeOf(o) === "always" ? "runs" : "offered"} ${when}; ${shown}`;
    }
    switch (o.status) {
        case "parked":
            if (o.skill)
                return `parked ${day(o.parkedAt)}, ${shown}; shown the next time the routine starts there`;
            return `parked ${day(o.parkedAt)}, ${shown}; shown at its moment, or from ${day(new Date(Date.parse(o.parkedAt) + DEADLINE_MS).toISOString())}`;
        case "offered":
            if (o.shown[0]?.reason === "asked")
                return `asked for on ${day(o.shown[0].at)}; no answer saved yet`;
            return o.shown.length >= (o.skill ? SKILL_MAX_SHOWN : MAX_SHOWN) ? `unanswered, ${shown}; it will not be shown again` : `no answer yet, ${shown}`;
        case "later":
            if (o.answer.note === NO_REPLY)
                return `no reply, ${shown}; counted as later, asked again the next time the routine starts`;
            return `answered later on ${day(o.answer.at)}, ${shown}`;
        case "covered":
            return `covered by ${o.answer?.note ?? "a skill"}, saved ${day(o.answer?.at ?? o.parkedAt)}; not offered again`;
        default:
            return `${o.status} ${day(o.answer?.at ?? o.parkedAt)}${o.answer?.note ? ` (${o.answer.note})` : ""}`;
    }
}
/** Picks that went to the skill, picks that went against it, and cases still to answer. "Same" counts for neither. */
export function pickTally(p) {
    const answered = p.cases.filter((c) => c.choice);
    const won = answered.filter((c) => c.choice === c.withSide).length;
    const lost = answered.filter((c) => c.choice !== c.withSide && c.choice !== "same").length;
    return { won, lost, left: p.cases.length - answered.length };
}
/** The blind pick in plain words, for the list. */
function pickLine(p) {
    const { won, left } = pickTally(p);
    const of = `${won} of ${p.cases.length - left} picks went to the skill`;
    return p.result ? `Blind pick: ${p.result}; ${of}` : `Blind pick: not finished; ${of} so far`;
}
function renderOffer(o) {
    const lines = [`${o.id}  [${o.project}]`, `  ${o.text}`, `  Why: ${o.why}`];
    if (o.skill?.draft)
        lines.push(`  Draft: ${o.skill.draft}`);
    if (o.pick)
        lines.push(`  ${pickLine(o.pick)}`);
    return [...lines, `  ${stateOf(o)}`].join("\n");
}
export function renderOffers(offers) {
    if (offers.length)
        return offers.map(renderOffer).join("\n\n");
    return "No offers yet. Watchful parks one when its daily scan finds a routine you repeat that has no skill. To ask for a skill now: /watchful:skill";
}
