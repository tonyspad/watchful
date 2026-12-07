/**
 * Skill factory detection (ADR-0008): find prompts, workflows, and artifacts that recur across sessions and
 * would scale as a skill. Mechanical, corpus-level, no model.
 */
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { outputTokens, callsInTurn } from "../model/session.js";
import { usd } from "../model/pricing.js";
import { HOME_PROJECT, repoName, repoRoot, sessionProject } from "../util/repo.js";
import { readJsonl } from "../util/fs.js";
import { jaccard, pushTo } from "../util/text.js";
import { DAY_MS } from "../util/time.js";
/** A routine counts as still in use when it was seen in this many days. */
export const RECENT_DAYS = 14;
const STOP = new Set("the a an and or to of in on for with this that it is are be do let's lets ok okay yes no please can you i we my me now then just also into from as at by up out go".split(" "));
const ACK_RE = /^(ok(ay)?|yes|yep|sure|no|nope|thanks|thank you|sorry|let'?s do( it| that| #?\d+)?|do it|go|go ahead|continue|proceed|what'?s going on( here)?\??|why\??|hmm|wait)[.! ]*$/i;
/** Strip pasted-content blocks and harness boilerplate that appear inside user turns. */
function userWords(t) {
    return t.replace(/<pasted_content[^>]*>[\s\S]*?<\/pasted_content[^>]*>/g, " pasted ").replace(/<[^>]+>/g, " ").replace(/\[(Pasted text|Image)[^\]]*\]/g, " pasted ").trim();
}
function normalizePrompt(t) {
    return userWords(t).toLowerCase().replace(/['’]/g, "").replace(/https?:\S+/g, " url ").replace(/(~|\/)[\w./-]+/g, " path ").replace(/\d+/g, " n ").replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
}
/** A command the user ran themselves: a `!` line, or a bare CLI call ("claude remote-control --name x"). Nothing for a skill to do. */
const SHELL_RE = /^!|^(claude|npm|npx|pnpm|yarn|bun|node|tsx|vercel|git|gh|python3?|pip|brew|docker|curl)\s+\S*\s*-/;
const ACK_VOCAB = new Set("go ahead yes yeah yep ok okay sure let lets do it continue proceed fine sounds good great cool nice thanks thank that this one option number next please try again start run all both keep going right correct agreed done perfect love what going here tell status update steps step now happening happened why how wait hmm".split(" "));
/** A word that only acknowledges or steers ("run", "next", "what"); it names no task. */
export const isAckWord = (w) => ACK_VOCAB.has(w);
/** Text the harness or another session put in the user's turn: notices and messages the user never typed. */
const FOREIGN_RE = /^\s*\[(SYSTEM NOTIFICATION|Cross-session idle notice)|another claude session sent a message|<(agent|cross-session)-message/i;
export function isNoise(t) {
    if (FOREIGN_RE.test(t))
        return true;
    const s = userWords(t);
    if (!s || /^base directory for this skill/i.test(s) || /^(pasted\s*)+$/i.test(s) || /^this session is being continued/i.test(s))
        return true;
    if (SHELL_RE.test(s) || /^\[your previous response had no visible output/i.test(s))
        return true;
    if (ACK_RE.test(s.replace(/^okay,?\s*/i, "")))
        return true;
    const words = normalizePrompt(s).split(" ").filter(Boolean);
    if (words.length < 4 || words.length > 80)
        return true;
    // Short prompts made only of acknowledgment words ("ok let's go", "yeah go ahead with option n") are noise.
    const content = words.filter((w) => w.length >= 3 && !STOP.has(w) && w !== "path" && w !== "url" && w !== "pasted");
    return content.length === 0 || (words.length <= 8 && content.every((w) => ACK_VOCAB.has(w)));
}
/** Text another session or a paste put in the user's turn, not something the user asked for. */
const INJECTED_RE = /another claude session sent a message|<agent-message|^\s*(\[pasted text[^\]]*\]|\[image #\d+\]|<pasted_content)/i;
/** A question or a wait ("how are we doing?", "what's next", "estimated time to complete", "let me know when it finishes"). */
const QUESTION_RE = /\?\s*$|^(ok(ay)?|so|and|great|but|yeah)?[\s,.]*(how|what|whats|what's|can|could|do|does|did|should|is|are|where|when|why|let me know|estimated time|eta)\b/i;
/** An error report ("getting internal server error", a pasted stack). Fixing a new bug each time is not a routine. */
const ERROR_RE = /\b(error|exception|traceback|failed|not found)\b/i;
/**
 * A cluster is a task a skill could do when most of its prompts ask for work. Most of a cluster being questions,
 * error reports, or pasted text means a conversation habit: on the first user's 30 days, 17 of 50 clusters, none of them a task.
 */
export function asksForWork(texts) {
    const notWork = texts.filter((t) => INJECTED_RE.test(t) || QUESTION_RE.test(t.trim()) || ERROR_RE.test(t)).length;
    return notWork * 2 < texts.length;
}
function shingles(text, n = 3) {
    const w = text.split(" ").filter(Boolean);
    const out = new Set();
    for (let i = 0; i + n <= w.length; i++)
        out.add(w.slice(i, i + n).join(" "));
    if (!out.size)
        for (const x of w)
            out.add(x);
    return out;
}
/** Tool shape: name for most tools, name plus the first two words for Bash. */
export function toolShape(name, input) {
    if (name === "Bash" && typeof input.command === "string") {
        const cmd = input.command.replace(/^\s*(cd\s+\S+\s*(&&|;)\s*)+/, "").trim();
        const first = cmd.split(/\s+/)[0] ?? "";
        if (/(^|\/)python3?(\.\d+)?$/.test(first))
            return "Bash:python";
        const words = cmd.split(/\s+/).slice(0, 2).map((w) => w.split("/").pop().replace(/[^\w.:-]/g, "")).filter(Boolean);
        return `Bash:${words.join(" ")}`;
    }
    return name;
}
/** Prompts from ~/.claude/history.jsonl: a longer horizon than the transcripts on disk, without tool or token detail. */
export async function historyPrompts(path = process.env.WATCHFUL_CLAUDE_HISTORY ?? join(homedir(), ".claude", "history.jsonl"), cap = 500) {
    const out = [];
    for (const r of await readJsonl(path)) {
        if (!r?.display || !r.sessionId)
            continue;
        const at = r.timestamp ? new Date(r.timestamp) : undefined;
        if (at && Number.isNaN(at.getTime()))
            continue;
        const project = repoName(r.project) ?? HOME_PROJECT;
        out.push({ sessionId: r.sessionId, project, text: String(r.display).slice(0, cap), timestamp: at?.toISOString() });
    }
    return out;
}
export function occurrences(sessions, history = []) {
    const out = [];
    const covered = new Set(sessions.map((s) => s.file.sessionId));
    for (const h of history) {
        if (covered.has(h.sessionId) || isNoise(h.text))
            continue;
        out.push({ sessionId: h.sessionId, project: h.project, timestamp: h.timestamp, text: h.text, tokens: 0, usd: 0, toolSeq: [] });
    }
    for (const s of sessions) {
        // A subagent's prompts are the brief Claude wrote for it, not a routine of the user's.
        if (s.file.isSubagent)
            continue;
        const project = sessionProject(s.cwd, s.file.projectSlug);
        for (let i = 0; i < s.prompts.length; i++) {
            const p = s.prompts[i];
            if (isNoise(p.text))
                continue;
            const end = s.prompts[i + 1]?.turnIndex ?? s.turns.length;
            let tokens = 0;
            let dollars = 0;
            const toolSeq = [];
            let firstToolUseId;
            for (let t = p.turnIndex; t < end; t++) {
                const turn = s.turns[t];
                if (!turn)
                    continue;
                const calls = callsInTurn(s, t);
                const res = Math.round(calls.reduce((a, c) => a + c.resultBytes, 0) / 4);
                tokens += outputTokens(turn) + res;
                dollars += usd({ output: outputTokens(turn), input: res }, turn.model);
                for (const c of calls) {
                    toolSeq.push(toolShape(c.name, c.input));
                    firstToolUseId ??= c.id;
                }
            }
            out.push({ sessionId: s.file.sessionId, project, timestamp: p.timestamp, text: p.text, tokens, usd: dollars, toolSeq, firstToolUseId, promptIndex: i });
        }
    }
    return out;
}
/** Tool shapes that are just reading or scripting; sequences made only of these are exploration, not a workflow. */
const EXPLORE_RE = /^(Read|Edit|Write|Grep|Glob|ToolSearch|Bash:(python|node|npx|tsx|cat|ls|head|tail|find|rg|grep|sed|awk|wc|echo|pwd|which|du|df|stat|file|jq|diff|tree|for|while|nohup|git (log|status|diff|show)|test|mkdir|cp|mv|cd)\b.*)$/;
/** Harness and conversation tools that describe how the session ran, not what the user's task was. */
const HARNESS_RE = /^(AskUserQuestion|ExitPlanMode|EnterPlanMode|ToolSearch|Skill|Agent|SendMessage|ListAgents|TaskUpdate|TaskCreate|TodoWrite|ScheduleWakeup|Monitor|ReportFindings|Artifact)$/;
/** The upper middle value, 0 for none. Keeps reported per-run token figures on a real observed value. */
function upperMedian(xs) {
    if (!xs.length)
        return 0;
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
}
function nameFor(texts) {
    const freq = new Map();
    for (const t of texts)
        for (const w of contentWords(t))
            freq.set(w, (freq.get(w) ?? 0) + 1);
    const top = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([w]) => w);
    return top.join("-") || "recurring-prompt";
}
function spread(projects) {
    return projects.size >= 3 ? 2 : projects.size === 2 ? 1.5 : 1;
}
function build(kind, name, description, occ, toolSequence) {
    const sessions = new Set(occ.map((o) => o.sessionId));
    const projects = new Set(occ.map((o) => o.project));
    const withTokens = occ.filter((o) => o.tokens > 0);
    const tokensPerRun = upperMedian((withTokens.length ? withTokens : occ).map((o) => o.tokens));
    const tokensTotal = occ.reduce((a, o) => a + o.tokens, 0);
    const usdTotal = occ.reduce((a, o) => a + o.usd, 0);
    const examples = [...new Set(occ.map((o) => o.text.replace(/\s+/g, " ").trim().slice(0, 100)))].slice(0, 3);
    return {
        name, kind, description, occurrences: occ.length, sessions: sessions.size, projects: [...projects], tokensPerRun, tokensTotal, usdTotal, examples, toolSequence,
        // How often and how widely, not tokens: prompts from history.jsonl carry no token counts, and a long wait
        // ("let me know when it finishes") is costly without being work a skill could do.
        score: occ.length * sessions.size * spread(projects),
        evidence: occ.slice(0, 5).map((o) => ({ sessionId: o.sessionId, toolUseId: o.firstToolUseId, quote: o.text.replace(/\s+/g, " ").trim().slice(0, 120) })),
        ...(kind === "prompt" ? { match: [...sharedWords(occ, matchWords)].sort() } : {}),
    };
}
export function contentWords(t) {
    return new Set(normalizePrompt(t).split(" ").filter((w) => w.length >= 3 && !STOP.has(w) && w !== "path" && w !== "url"));
}
/** A family seen in fewer sessions is one stretch of work: on the first user's 30 days, both such families were one page's copy edits. */
const MIN_FAMILY_SESSIONS = 3;
export function clusterPrompts(occ, minOcc = 3, minSessions = 2, similarity = 0.5, now = Date.now(), skills = []) {
    const { cands, occByName } = promptClusters(occ, minOcc, minSessions, similarity);
    const out = mergeFamilies(cands, occByName, rarity(occ)).filter((c) => c.sessions >= MIN_FAMILY_SESSIONS);
    // Recent use is counted with the matcher the hook uses, over every prompt. Cluster membership misses new
    // wordings: on the first user's prompts the labels routine had 0 recent members and 11 recent matches (2026-11-16).
    const late = occ.filter((o) => o.timestamp && now - Date.parse(o.timestamp) <= RECENT_DAYS * DAY_MS);
    for (const c of out) {
        const hits = late.filter((o) => matchesIdea(o.text, c.match ?? []));
        // A start an installed skill already handles is not a start with no skill (ADR-0053 item 1).
        const by = hits.map((o) => coveringSkill(o.text, skills, o.project));
        const open = hits.filter((_, i) => !by[i]);
        c.recent = { sessions: new Set(open.map((o) => o.sessionId)).size, projects: [...new Set(open.map((o) => o.project))] };
        c.existing = mostCovered(by);
    }
    return out;
}
/** The skill that handled at least 2 and at least half of a routine's recent starts, if one did. */
function mostCovered(by) {
    const n = new Map();
    for (const name of by)
        if (name)
            n.set(name, (n.get(name) ?? 0) + 1);
    const [top] = [...n].sort((a, b) => b[1] - a[1]);
    return top && top[1] >= 2 && top[1] * 2 >= by.length ? top[0] : undefined;
}
/** Prompt clusters before they merge into families, with each cluster's occurrences by name. */
function promptClusters(occ, minOcc = 3, minSessions = 2, similarity = 0.5) {
    const clusters = [];
    for (const o of occ) {
        const norm = normalizePrompt(o.text);
        const sg = shingles(norm);
        const cw = contentWords(o.text);
        const hit = clusters.find((c) => jaccard(c.sg, sg) >= similarity || (cw.size >= 2 && jaccard(c.cw, cw) >= similarity));
        if (hit)
            hit.items.push(o);
        else
            clusters.push({ sg, cw, items: [o] });
    }
    const kept = clusters.filter((c) => c.items.length >= minOcc && new Set(c.items.map((i) => i.sessionId)).size >= minSessions && asksForWork(c.items.map((i) => i.text)));
    const occByName = new Map();
    const cands = kept.map((c) => {
        const seqs = c.items.map((i) => i.toolSeq.slice(0, 8).join(" > ")).filter(Boolean);
        const common = [...new Set(seqs)].sort((a, b) => seqs.filter((x) => x === b).length - seqs.filter((x) => x === a).length)[0] ?? "";
        let name = nameFor(c.items.map((i) => i.text));
        while (occByName.has(name))
            name += "-2";
        occByName.set(name, c.items);
        return build("prompt", name, `You ask for this repeatedly: "${c.items[0].text.replace(/\s+/g, " ").slice(0, 80)}"`, c.items, common ? common.split(" > ") : []);
    });
    return { cands, occByName };
}
/** How rare each content word is across all prompts (inverse document frequency), so "dev server" outweighs "here". */
function rarity(occ) {
    const df = new Map();
    for (const o of occ)
        for (const w of coreWords(o.text))
            df.set(w, (df.get(w) ?? 0) + 1);
    return (w) => Math.log((occ.length + 1) / (1 + (df.get(w) ?? 0)));
}
/** Content words with "here's" read as "here", so "here is the file" and "here's the file" share a word. */
const coreWords = (t) => new Set([...contentWords(t)].filter((w) => w !== "pasted").map((w) => (w === "heres" ? "here" : w)));
/** Path-like text in a prompt; a shell-escaped space or bracket stays inside the path. */
export const PATH_RE = /(?:~|\/)(?:\\.|[^\s\\])+/g;
/** The kind of file a path names: its name up to the first number, without the extension ("labels_position"). */
export const fileKind = (path) => {
    const name = path.split("/").pop() ?? "";
    return name.replace(/\.[A-Za-z0-9]+$/, "").replace(/[ _-]+\(?\d.*$/, "") || name;
};
/** A prompt with each pasted path shown as `<file>`, short enough to quote. */
export const withoutPaths = (t) => t.replace(PATH_RE, "<file>");
/**
 * Core words plus the shape of each pasted path (`dir:downloads`, `ext:json`). Clustering drops paths, so "okay
 * here you go <file>" is the one word "here"; the folder and the file type are what tell that routine apart.
 */
export function matchWords(t) {
    const out = coreWords(t);
    for (const p of userWords(t).match(PATH_RE) ?? []) {
        const ext = /\.([A-Za-z0-9]{1,5})$/.exec(p)?.[1];
        if (ext)
            out.add(`ext:${ext.toLowerCase()}`);
        const dir = /^(?:~|\/Users\/[^/]+|\/home\/[^/]+)\/([^/]+)\//.exec(p)?.[1];
        if (dir)
            out.add(`dir:${dir.toLowerCase()}`);
    }
    return out;
}
/** The words a group of prompts share: used by at least 2 of them and a third of them. */
function sharedWords(items, words) {
    const f = new Map();
    for (const o of items)
        for (const w of words(o.text))
            f.set(w, (f.get(w) ?? 0) + 1);
    const min = Math.max(2, items.length / 3);
    return new Set([...f].filter(([, n]) => n >= min).map(([w]) => w));
}
/** A cluster's shared core words. One-off words never drive a merge. */
const clusterCore = (items) => sharedWords(items, coreWords);
/** A prompt longer than this is a brief or a paste, not the short line that starts a routine. */
const MATCH_MAX_WORDS = 60;
/** The share of an idea's match words a prompt must carry (ADR-0044 item 3). */
const MATCH_SHARE = 0.6;
/** A prompt short enough to be the line that starts a routine. */
export const isShort = (prompt) => normalizePrompt(prompt).split(" ").length <= MATCH_MAX_WORDS;
/** Whether a prompt the user just typed starts the routine these match words describe. */
export function matchesIdea(prompt, match, share = MATCH_SHARE) {
    if (match.length < 2 || isNoise(prompt) || !isShort(prompt))
        return false;
    const w = matchWords(prompt);
    const hits = match.filter((m) => w.has(m)).length;
    return hits >= 2 && hits >= share * match.length;
}
/**
 * Merge prompt clusters that ask for the same work into one family ("test locally", "give me a link to test",
 * "restart the dev server"). Two clusters join when their cores share 2 or more words carrying half the rarity of the
 * smaller core; one shared word ("great", "here") glued "update claude.md" onto commits. A cluster with a one-word
 * core ("finish those up") names no task and is dropped. The family keeps its largest cluster's name, so a theme's
 * state and draft survive the merge.
 */
function mergeFamilies(cands, occByName, rare, threshold = 0.5) {
    const weight = (ws) => [...ws].reduce((a, w) => a + rare(w), 0);
    const close = (a, b) => {
        const shared = [...a].filter((w) => b.has(w));
        return shared.length >= 2 && weight(shared) >= threshold * Math.min(weight(a), weight(b));
    };
    const groups = [];
    for (const c of [...cands].sort((a, b) => b.occurrences - a.occurrences)) {
        const core = clusterCore(occByName.get(c.name) ?? []);
        if (core.size < 2)
            continue;
        groups.push({ cores: [core], members: [c] });
    }
    // Join until nothing changes, so a family does not depend on which phrasing came first.
    for (let i = 0; i < groups.length; i++) {
        for (let j = i + 1; j < groups.length; j++) {
            if (!groups[i].cores.some((a) => groups[j].cores.some((b) => close(a, b))))
                continue;
            groups[i].members.push(...groups[j].members);
            groups[i].cores.push(...groups[j].cores);
            groups.splice(j, 1);
            j = i;
        }
    }
    return groups.map((g) => {
        if (g.members.length === 1)
            return g.members[0];
        const occ = g.members.flatMap((m) => occByName.get(m.name) ?? []);
        const head = g.members[0];
        const merged = build("prompt", head.name, `A family of ${g.members.length} phrasings you use repeatedly, e.g. "${head.examples[0]}"`, occ, head.toolSequence);
        merged.examples = [...new Set(g.members.flatMap((m) => m.examples))].slice(0, 5);
        return merged;
    });
}
export function clusterWorkflows(occ, minSessions = 3) {
    const grams = new Map();
    for (const o of occ) {
        const raw = o.toolSeq.filter((t) => !HARNESS_RE.test(t));
        const seq = raw.filter((t, i) => i === 0 || t !== raw[i - 1]); // collapse consecutive repeats
        const seen = new Set();
        for (let n = 3; n <= 6; n++)
            for (let i = 0; i + n <= seq.length; i++) {
                const gram = seq.slice(i, i + n);
                const g = gram.join(" > ");
                if (seen.has(g) || new Set(gram).size < 2 || gram.every((x) => EXPLORE_RE.test(x)))
                    continue;
                seen.add(g);
                pushTo(grams, g, o);
            }
    }
    const kept = [...grams.entries()].filter(([, os]) => { const ss = new Set(os.map((o) => o.sessionId)).size; const ps = new Set(os.map((o) => o.project)).size; return ss >= minSessions && (ps >= 2 || ss >= 4); }).sort((a, b) => b[0].length - a[0].length);
    const out = [];
    const covered = new Set();
    for (const [g, os] of kept) {
        if ([...covered].some((c) => c.includes(g)))
            continue;
        covered.add(g);
        out.push(build("workflow", g.split(" > ").map((x) => x.replace(/^Bash:/, "").replace(/\W+/g, "-")).join("_").slice(0, 60), `This tool sequence recurs across sessions: ${g}`, os, g.split(" > ")));
    }
    return out.slice(0, 10);
}
function clusterArtifacts(sessions, minSessions = 3) {
    const byName = new Map();
    for (const s of sessions) {
        const project = sessionProject(s.cwd, s.file.projectSlug);
        for (const c of s.toolCalls) {
            if (c.name !== "Write" || typeof c.input.file_path !== "string")
                continue;
            const p = c.input.file_path;
            if (/\/\.claude\/plans\//.test(p))
                continue;
            const base = basename(p).replace(/\d+/g, "N");
            pushTo(byName, base, { sessionId: s.file.sessionId, project, toolUseId: c.id, ts: c.timestamp });
        }
    }
    const out = [];
    for (const [base, ws] of byName) {
        const sessions = new Set(ws.map((w) => w.sessionId));
        if (sessions.size < minSessions)
            continue;
        const projects = new Set(ws.map((w) => w.project));
        out.push({
            name: `write-${base.replace(/\W+/g, "-").toLowerCase()}`, kind: "artifact", description: `A file named like ${base} is written in ${sessions.size} sessions`,
            occurrences: ws.length, sessions: sessions.size, projects: [...projects], tokensPerRun: 0, tokensTotal: 0, usdTotal: 0, examples: [base], toolSequence: ["Write"],
            score: ws.length * 500 * spread(projects), evidence: ws.slice(0, 5).map((w) => ({ sessionId: w.sessionId, toolUseId: w.toolUseId, quote: `Write ${base}` })),
        });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 10);
}
/** A file kind shorter than this ("x", "data") names too little to tie a prompt to a skill. */
const MIN_KIND = 6;
/**
 * The installed skill that already handles a prompt (ADR-0053 item 1). A prompt that pastes a file is judged
 * by the file alone: the skill's name or description names its kind. The few words beside a path say too
 * little: on the first user's 20 hand-overs they tied 2 to a skill that does not handle them (2026-12-04). A prompt
 * with no file is covered when it is phrased in the skill's words. A project skill counts only in its project.
 */
export function coveringSkill(prompt, skills, project) {
    const paths = userWords(prompt).match(PATH_RE) ?? [];
    const kinds = paths.map((p) => fileKind(p).toLowerCase()).filter((k) => k.length >= MIN_KIND);
    return skills.find((s) => {
        if (s.project && s.project !== project)
            return false;
        if (!paths.length)
            return phrasedIn(prompt, skillWords(s));
        const text = `${s.name} ${s.description}`.toLowerCase();
        return kinds.some((k) => text.includes(k));
    })?.name;
}
/** The skills a session in `cwd` loads from disk: its project's `.claude/skills/` and the user's own. */
export async function installedSkills(cwd, userHome = homedir()) {
    const user = process.env.WATCHFUL_CLAUDE_SKILLS?.split(":")[0] ?? join(userHome, ".claude", "skills");
    const root = repoRoot(cwd, userHome) ?? cwd;
    const own = root ? await existingSkills([join(root, ".claude", "skills")]) : [];
    return [...own.map((s) => ({ ...s, project: repoName(cwd, userHome) })), ...(await existingSkills([user]))];
}
/** Every project skill of the repos these sessions ran in. */
async function projectSkills(sessions) {
    const cwds = new Map();
    for (const s of sessions) {
        const root = repoRoot(s.cwd);
        if (root && !cwds.has(root))
            cwds.set(root, s.cwd);
    }
    const out = [];
    for (const [root, cwd] of cwds) {
        const found = await existingSkills([join(root, ".claude", "skills")]);
        out.push(...found.map((s) => ({ ...s, project: repoName(cwd) })));
    }
    return out;
}
export async function existingSkills(roots) {
    const home = homedir();
    const dirs = roots ?? (process.env.WATCHFUL_CLAUDE_SKILLS ? process.env.WATCHFUL_CLAUDE_SKILLS.split(":") : [join(home, ".claude", "skills"), join(home, ".claude", "plugins", "cache"), join(home, ".claude", "commands")]);
    const out = [];
    async function walk(dir, depth) {
        if (depth > 6)
            return;
        let entries = [];
        try {
            entries = await readdir(dir);
        }
        catch {
            return;
        }
        for (const e of entries) {
            const p = join(dir, e);
            if (e === "SKILL.md" || (dir.endsWith("commands") && e.endsWith(".md"))) {
                try {
                    const text = await readFile(p, "utf8");
                    const name = /^name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? basename(dir);
                    const description = /^description:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? text.split("\n").find((l) => l.trim() && !l.startsWith("#") && !l.startsWith("---"))?.trim() ?? "";
                    out.push({ name, description, path: p });
                }
                catch { /* skip */ }
            }
            else if (!e.startsWith(".") && e !== "node_modules")
                await walk(p, depth + 1);
        }
    }
    for (const d of dirs)
        await walk(d, 0);
    return out;
}
/** The words of a skill's name and description, which lists what triggers it. */
export const skillWords = (s) => new Set(`${s.name} ${s.description}`.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3));
/** Whether one prompt is phrased in a skill's words: 2 or more content words, two thirds of them the skill's. */
export function phrasedIn(prompt, words) {
    const cw = [...contentWords(prompt)];
    return cw.length >= 2 && cw.filter((w) => words.has(w)).length * 3 >= cw.length * 2;
}
/** True when most examples are phrased in the skill's own description. */
function inDescription(examples, s) {
    const sw = skillWords(s);
    return examples.filter((e) => phrasedIn(e, sw)).length * 2 > examples.length;
}
export function matchExisting(c, skills) {
    const words = new Set(c.name.split("-").concat(nameFor(c.examples).split("-")).filter((w) => w.length >= 4));
    for (const s of skills) {
        if (c.kind === "prompt" && inDescription(c.examples, s))
            return s.name;
        const nameWords = new Set(s.name.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 4));
        const sw = new Set(`${s.name} ${s.description}`.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 4));
        const inName = [...words].some((w) => nameWords.has(w));
        const inter = [...words].filter((w) => sw.has(w)).length;
        if (inName && inter >= 2 && inter / Math.max(1, words.size) >= 0.5)
            return s.name;
    }
    return undefined;
}
export async function detectSkillCandidates(sessions, skills, history, now = Date.now()) {
    const occ = occurrences(sessions, history ?? (await historyPrompts()));
    const existing = skills ?? [...(await projectSkills(sessions)), ...(await existingSkills())];
    const all = [...clusterPrompts(occ, 3, 2, 0.5, now, existing), ...clusterWorkflows(occ), ...clusterArtifacts(sessions)];
    // A project skill is matched by what it handled lately (`clusterPrompts`), never by its words alone: its
    // words say nothing about a routine in another project.
    const anywhere = existing.filter((s) => !s.project);
    for (const c of all)
        c.existing = matchExisting(c, anywhere) ?? c.existing;
    const order = { prompt: 0, workflow: 1, artifact: 2 };
    return all.sort((a, b) => order[a.kind] - order[b.kind] || b.score - a.score);
}
