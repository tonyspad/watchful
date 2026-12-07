/**
 * In-session handoff recommendation. On each new user request (UserPromptSubmit), when this session carries far
 * more than a fresh one would, Watchful adds a short note to Claude's context. Claude judges whether the request
 * starts a new task. If it does, Claude recommends a handoff note and /clear in its own reply; if the task is
 * under way, Claude ends its reply with a /compact line to type (ADR-0052 item 3).
 *
 * No fixed token threshold: the bar is the user's own fresh-session context (median context at the 10th call
 * of recent sessions). A handoff costs about one call at the current size; each later call saves the current
 * size minus the baseline. At 2x the baseline that breaks even in 2 calls, and the first user's requests average
 * about 9 calls (30 days of transcripts, 2026-09-28). The real cost of a handoff is lost context, so the
 * trigger is the task boundary, and Claude judges it.
 *
 * The ratio is 2.5 (ADR-0041 item 5): at 2, a handoff file followed 13 of 141 notes within 15 minutes
 * (counted 2026-11-14), under the 20% bar, and half the notes fired below 2.5x.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { readJsonOr, writeAtomic } from "../util/fs.js";
import { localDay } from "../util/time.js";
export const HANDOFF = {
    /** Recommend once the session carries this many times the baseline. */
    ratio: 2.5,
    /** Fresh-session context before enough sessions have been seen. The first user's median, 2026-09-28. */
    defaultBaseline: 78_000,
    /** Samples kept for the rolling median. */
    samples: 30,
    /** After a recommendation, wait until the context grows by this factor before the next. */
    backoff: 1.5,
    /** A handoff or a typed /compact this soon after a note follows it (ADR-0041 item 5, ADR-0052 item 2). */
    followMs: 15 * 60_000,
};
const baselinePath = (home) => join(home, "state", "baseline.json");
export async function loadBaseline(home) {
    return readJsonOr(baselinePath(home), { samples: [] });
}
export async function addBaselineSample(home, ctx) {
    const b = await loadBaseline(home);
    b.samples = [...b.samples, ctx].slice(-HANDOFF.samples);
    await writeAtomic(baselinePath(home), JSON.stringify(b));
}
/** Median of the samples; the default until 5 sessions have been seen. */
export function baselineTokens(b) {
    if (b.samples.length < 5)
        return HANDOFF.defaultBaseline;
    const s = [...b.samples].sort((x, y) => x - y);
    return s[s.length >> 1];
}
/** Whether to recommend a handoff on this request. Pure. */
export function shouldRecommend(s, baseline) {
    const ctx = s.lastContext ?? 0;
    if (ctx < HANDOFF.ratio * baseline)
        return false;
    if (s.handoffNudge && ctx < s.handoffNudge.context * HANDOFF.backoff)
        return false;
    return true;
}
/** Where the note goes: the project's .scratch folder when it has one, else ~/.watchful/handoffs. */
export function handoffPath(home, cwd, now = new Date()) {
    const date = `${localDay(now)}-${now.toTimeString().slice(0, 5).replace(":", "")}`;
    if (cwd && existsSync(join(cwd, ".scratch")))
        return join(cwd, ".scratch", `handoff-${date}.md`);
    return join(home, "handoffs", `${cwd ? basename(cwd) : "session"}-${date}.md`);
}
/** Whether the user has their own handoff skill, which then owns the note's format. */
export const hasHandoffSkill = (skills = process.env.WATCHFUL_CLAUDE_SKILLS?.split(":")[0] ?? join(homedir(), ".claude", "skills")) => existsSync(join(skills, "handoff", "SKILL.md"));
/** A file named like a handoff note. */
export const isHandoffFile = (path) => /handoff[^/]*\.md$/i.test(path);
/** A shell redirect or `tee` into a file named like a handoff note. Reading one with `cat` is not a write. */
const SHELL_WRITE = /(?:>>?|\btee\s+(?:-a\s+)?)\s*["']?[^\s"'|;&]*handoff[^/\s"'|;&]*\.md/i;
/**
 * Whether a tool call writes a handoff (ADR-0052 item 1): the handoff skill was loaded, whatever file it then
 * writes to, or a file named like a handoff note was written with Write, Edit or the shell.
 */
export function writesHandoff(tool, input) {
    if (tool === "Skill")
        return typeof input.skill === "string" && /(^|:)handoff$/.test(input.skill);
    if (tool === "Write" || tool === "Edit")
        return typeof input.file_path === "string" && isHandoffFile(input.file_path);
    return tool === "Bash" && typeof input.command === "string" && SHELL_WRITE.test(input.command);
}
const kTokens = (n) => (n >= 1_000_000 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`);
/** The line the user is shown directly when the recommendation fires (ADR-0058 item 1). */
export function handoffMessage(s, baseline) {
    return `Watchful: this session re-sends about ${kTokens(s.lastContext ?? 0)} tokens on every call; a fresh session starts near ${kTokens(baseline)}. Claude will suggest a handoff note or a /compact line.`;
}
/**
 * The note added to Claude's context. Short: it is paid for on every later call. Two branches (ADR-0052 item 3):
 * a new task gets the handoff recommendation at the top of the reply, a task under way gets a `/compact` line
 * at the end of it.
 */
export function recommendation(s, baseline, path, skill = false) {
    const k = (n) => (n >= 1_000_000 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`);
    const ctx = s.lastContext ?? 0;
    const perRequest = Math.max(1, Math.round((s.apiCalls ?? s.turns) / Math.max(1, s.userMessages ?? 1)));
    const saving = (ctx - baseline) * perRequest;
    return [
        `Watchful: this session re-sends about ${k(ctx)} tokens on every call; a fresh session starts near ${k(baseline)}.`,
        `At about ${perRequest} calls per request, that is roughly ${k(saving)} tokens each.`,
        `If the user's message starts a new task, open your reply with a short recommendation:`,
        skill
            ? `use the handoff skill to write a note, then /clear and say go; Watchful points the new session at it.`
            : `write a handoff note (goal, decisions, open tasks, key files) to ${path}, then /clear and say go; Watchful points the new session at it.`,
        `Write it only if they agree.`,
        `If it continues the current task, do the work, then end with one line starting "Watchful:":`,
        `a /compact line to type, naming what to keep (goal, decisions, files).`,
    ].join(" ");
}
