/**
 * Grouping what recurs into routines: prompts that ask for the same work (merged into families), tool
 * sequences that repeat across sessions, and files written again and again.
 */
import { basename } from "node:path";
import type { Session } from "../model/session.js";
import { sessionProject } from "../util/repo.js";
import { jaccard, pushTo } from "../util/text.js";
import { DAY_MS } from "../util/time.js";
import { coveringSkill } from "./installed.js";
import { coreWords, matchesIdea, matchWords } from "./match.js";
import { RECENT_DAYS, type ExistingSkill, type Occurrence, type SkillCandidate } from "./types.js";
import { asksForWork, contentWords, nameFor, normalizePrompt } from "./words.js";

function shingles(text: string, n = 3): Set<string> {
  const w = text.split(" ").filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(" "));
  if (!out.size) for (const x of w) out.add(x);
  return out;
}

/** Tool shapes that are just reading or scripting; sequences made only of these are exploration, not a workflow. */
const EXPLORE_RE = /^(Read|Edit|Write|Grep|Glob|ToolSearch|Bash:(python|node|npx|tsx|cat|ls|head|tail|find|rg|grep|sed|awk|wc|echo|pwd|which|du|df|stat|file|jq|diff|tree|for|while|nohup|git (log|status|diff|show)|test|mkdir|cp|mv|cd)\b.*)$/;
/** Harness and conversation tools that describe how the session ran, not what the user's task was. */
const HARNESS_RE = /^(AskUserQuestion|ExitPlanMode|EnterPlanMode|ToolSearch|Skill|Agent|SendMessage|ListAgents|TaskUpdate|TaskCreate|TodoWrite|ScheduleWakeup|Monitor|ReportFindings|Artifact)$/;

/** The upper middle value, 0 for none. Keeps reported per-run token figures on a real observed value. */
function upperMedian(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function spread(projects: Set<string>): number {
  if (projects.size >= 3) return 2;
  return projects.size === 2 ? 1.5 : 1;
}

function build(
  kind: SkillCandidate["kind"],
  name: string,
  description: string,
  occ: Occurrence[],
  toolSequence: string[],
): SkillCandidate {
  const sessions = new Set(occ.map((o) => o.sessionId));
  const projects = new Set(occ.map((o) => o.project));
  const withTokens = occ.filter((o) => o.tokens > 0);
  const tokensPerRun = upperMedian((withTokens.length ? withTokens : occ).map((o) => o.tokens));
  const tokensTotal = occ.reduce((a, o) => a + o.tokens, 0);
  const usdTotal = occ.reduce((a, o) => a + o.usd, 0);
  const examples = [...new Set(occ.map((o) => o.text.replace(/\s+/g, " ").trim().slice(0, 100)))].slice(0, 3);
  return {
    name, kind, description, occurrences: occ.length, sessions: sessions.size, projects: [...projects],
    tokensPerRun, tokensTotal, usdTotal, examples, toolSequence,
    // How often and how widely, not tokens: prompts from history.jsonl carry no token counts, and a long wait
    // ("let me know when it finishes") is costly without being work a skill could do.
    score: occ.length * sessions.size * spread(projects),
    evidence: occ.slice(0, 5).map((o) => ({
      sessionId: o.sessionId,
      toolUseId: o.firstToolUseId,
      quote: o.text.replace(/\s+/g, " ").trim().slice(0, 120),
    })),
    ...(kind === "prompt" ? { match: [...sharedWords(occ, matchWords)].sort() } : {}),
  };
}

/**
 * A family seen in fewer sessions is one stretch of work: on the first user's 30 days, both such families were
 * one page's copy edits.
 */
const MIN_FAMILY_SESSIONS = 3;

export function clusterPrompts(
  occ: Occurrence[], minOcc = 3, minSessions = 2, similarity = 0.5, now = Date.now(), skills: ExistingSkill[] = [],
): SkillCandidate[] {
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
    c.recent = {
      sessions: new Set(open.map((o) => o.sessionId)).size,
      projects: [...new Set(open.map((o) => o.project))],
    };
    c.existing = mostCovered(by);
  }
  return out;
}

/** The skill that handled at least 2 and at least half of a routine's recent starts, if one did. */
function mostCovered(by: (string | undefined)[]): string | undefined {
  const n = new Map<string, number>();
  for (const name of by) if (name) n.set(name, (n.get(name) ?? 0) + 1);
  const [top] = [...n].sort((a, b) => b[1] - a[1]);
  return top && top[1] >= 2 && top[1] * 2 >= by.length ? top[0] : undefined;
}

/** Prompt clusters before they merge into families, with each cluster's occurrences by name. */
function promptClusters(
  occ: Occurrence[],
  minOcc = 3,
  minSessions = 2,
  similarity = 0.5,
): { cands: SkillCandidate[]; occByName: Map<string, Occurrence[]> } {
  const clusters: { sg: Set<string>; cw: Set<string>; items: Occurrence[] }[] = [];
  for (const o of occ) {
    const norm = normalizePrompt(o.text);
    const sg = shingles(norm);
    const cw = contentWords(o.text);
    const hit = clusters.find(
      (c) => jaccard(c.sg, sg) >= similarity || (cw.size >= 2 && jaccard(c.cw, cw) >= similarity),
    );
    if (hit) hit.items.push(o);
    else clusters.push({ sg, cw, items: [o] });
  }
  const kept = clusters.filter(
    (c) =>
      c.items.length >= minOcc &&
      new Set(c.items.map((i) => i.sessionId)).size >= minSessions &&
      asksForWork(c.items.map((i) => i.text)),
  );
  const occByName = new Map<string, Occurrence[]>();
  const cands = kept.map((c) => {
    const seqs = c.items.map((i) => i.toolSeq.slice(0, 8).join(" > ")).filter(Boolean);
    const common = [...new Set(seqs)]
      .sort((a, b) => seqs.filter((x) => x === b).length - seqs.filter((x) => x === a).length)[0] ?? "";
    let name = nameFor(c.items.map((i) => i.text));
    while (occByName.has(name)) name += "-2";
    occByName.set(name, c.items);
    return build(
      "prompt",
      name,
      `You ask for this repeatedly: "${c.items[0].text.replace(/\s+/g, " ").slice(0, 80)}"`,
      c.items,
      common ? common.split(" > ") : [],
    );
  });
  return { cands, occByName };
}

/** How rare each content word is across all prompts (inverse document frequency), so "dev server" outweighs "here". */
function rarity(occ: Occurrence[]): (w: string) => number {
  const df = new Map<string, number>();
  for (const o of occ) for (const w of coreWords(o.text)) df.set(w, (df.get(w) ?? 0) + 1);
  return (w) => Math.log((occ.length + 1) / (1 + (df.get(w) ?? 0)));
}

/** The words a group of prompts share: used by at least 2 of them and a third of them. */
function sharedWords(items: Occurrence[], words: (t: string) => Set<string>): Set<string> {
  const f = new Map<string, number>();
  for (const o of items) for (const w of words(o.text)) f.set(w, (f.get(w) ?? 0) + 1);
  const min = Math.max(2, items.length / 3);
  return new Set([...f].filter(([, n]) => n >= min).map(([w]) => w));
}

/** A cluster's shared core words. One-off words never drive a merge. */
const clusterCore = (items: Occurrence[]): Set<string> => sharedWords(items, coreWords);

/**
 * Merge prompt clusters that ask for the same work into one family ("test locally", "give me a link to test",
 * "restart the dev server"). Two clusters join when their cores share 2 or more words carrying half the rarity of the
 * smaller core; one shared word ("great", "here") glued "update claude.md" onto commits. A cluster with a one-word
 * core ("finish those up") names no task and is dropped. The family keeps its largest cluster's name, so a theme's
 * state and draft survive the merge.
 */
function mergeFamilies(
  cands: SkillCandidate[],
  occByName: Map<string, Occurrence[]>,
  rare: (w: string) => number,
  threshold = 0.5,
): SkillCandidate[] {
  const weight = (ws: Iterable<string>) => [...ws].reduce((a, w) => a + rare(w), 0);
  const close = (a: Set<string>, b: Set<string>) => {
    const shared = [...a].filter((w) => b.has(w));
    return shared.length >= 2 && weight(shared) >= threshold * Math.min(weight(a), weight(b));
  };
  const groups: { cores: Set<string>[]; members: SkillCandidate[] }[] = [];
  for (const c of [...cands].sort((a, b) => b.occurrences - a.occurrences)) {
    const core = clusterCore(occByName.get(c.name) ?? []);
    if (core.size < 2) continue;
    groups.push({ cores: [core], members: [c] });
  }
  // Join until nothing changes, so a family does not depend on which phrasing came first.
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      if (!groups[i].cores.some((a) => groups[j].cores.some((b) => close(a, b)))) continue;
      groups[i].members.push(...groups[j].members);
      groups[i].cores.push(...groups[j].cores);
      groups.splice(j, 1);
      j = i;
    }
  }
  return groups.map((g) => {
    if (g.members.length === 1) return g.members[0];
    const occ = g.members.flatMap((m) => occByName.get(m.name) ?? []);
    const head = g.members[0];
    const merged = build(
      "prompt",
      head.name,
      `A family of ${g.members.length} phrasings you use repeatedly, e.g. "${head.examples[0]}"`,
      occ,
      head.toolSequence,
    );
    merged.examples = [...new Set(g.members.flatMap((m) => m.examples))].slice(0, 5);
    return merged;
  });
}

export function clusterWorkflows(occ: Occurrence[], minSessions = 3): SkillCandidate[] {
  const grams = new Map<string, Occurrence[]>();
  for (const o of occ) {
    const raw = o.toolSeq.filter((t) => !HARNESS_RE.test(t));
    const seq = raw.filter((t, i) => i === 0 || t !== raw[i - 1]); // collapse consecutive repeats
    const seen = new Set<string>();
    for (let n = 3; n <= 6; n++) for (let i = 0; i + n <= seq.length; i++) {
      const gram = seq.slice(i, i + n);
      const g = gram.join(" > ");
      if (seen.has(g) || new Set(gram).size < 2 || gram.every((x) => EXPLORE_RE.test(x))) continue;
      seen.add(g);
      pushTo(grams, g, o);
    }
  }
  const kept = [...grams.entries()]
    .filter(([, os]) => {
      const ss = new Set(os.map((o) => o.sessionId)).size;
      const ps = new Set(os.map((o) => o.project)).size;
      return ss >= minSessions && (ps >= 2 || ss >= 4);
    })
    .sort((a, b) => b[0].length - a[0].length);
  const out: SkillCandidate[] = [];
  const covered = new Set<string>();
  for (const [g, os] of kept) {
    if ([...covered].some((c) => c.includes(g))) continue;
    covered.add(g);
    out.push(build(
      "workflow",
      g.split(" > ").map((x) => x.replace(/^Bash:/, "").replace(/\W+/g, "-")).join("_").slice(0, 60),
      `This tool sequence recurs across sessions: ${g}`,
      os,
      g.split(" > "),
    ));
  }
  return out.slice(0, 10);
}

export function clusterArtifacts(sessions: Session[], minSessions = 3): SkillCandidate[] {
  const byName = new Map<string, { sessionId: string; project: string; toolUseId: string; ts?: string }[]>();
  for (const s of sessions) {
    const project = sessionProject(s.cwd, s.file.projectSlug);
    for (const c of s.toolCalls) {
      if (c.name !== "Write" || typeof c.input.file_path !== "string") continue;
      const p = c.input.file_path;
      if (/\/\.claude\/plans\//.test(p)) continue;
      const base = basename(p).replace(/\d+/g, "N");
      pushTo(byName, base, { sessionId: s.file.sessionId, project, toolUseId: c.id, ts: c.timestamp });
    }
  }
  const out: SkillCandidate[] = [];
  for (const [base, ws] of byName) {
    const sessions = new Set(ws.map((w) => w.sessionId));
    if (sessions.size < minSessions) continue;
    const projects = new Set(ws.map((w) => w.project));
    out.push({
      name: `write-${base.replace(/\W+/g, "-").toLowerCase()}`,
      kind: "artifact",
      description: `A file named like ${base} is written in ${sessions.size} sessions`,
      occurrences: ws.length, sessions: sessions.size, projects: [...projects],
      tokensPerRun: 0, tokensTotal: 0, usdTotal: 0, examples: [base], toolSequence: ["Write"],
      score: ws.length * 500 * spread(projects),
      evidence: ws.slice(0, 5).map((w) => ({ sessionId: w.sessionId, toolUseId: w.toolUseId, quote: `Write ${base}` })),
    });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 10);
}
