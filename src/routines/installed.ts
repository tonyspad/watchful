/**
 * The skills already on disk, and whether one of them already handles a prompt or a routine (ADR-0053 item 1).
 */
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Session } from "../model/session.js";
import { repoName, repoRoot } from "../util/repo.js";
import { fileKind, PATH_RE } from "./match.js";
import type { ExistingSkill, SkillCandidate } from "./types.js";
import { contentWords, nameFor, userWords } from "./words.js";

/** A file kind shorter than this ("x", "data") names too little to tie a prompt to a skill. */
const MIN_KIND = 6;

/**
 * The installed skill that already handles a prompt (ADR-0053 item 1). A prompt that pastes a file is judged
 * by the file alone: the skill's name or description names its kind. The few words beside a path say too
 * little: on the first user's 20 hand-overs they tied 2 to a skill that does not handle them (2026-12-04). A prompt
 * with no file is covered when it is phrased in the skill's words. A project skill counts only in its project.
 */
export function coveringSkill(prompt: string, skills: ExistingSkill[], project?: string): string | undefined {
  const paths = userWords(prompt).match(PATH_RE) ?? [];
  const kinds = paths.map((p) => fileKind(p).toLowerCase()).filter((k) => k.length >= MIN_KIND);
  return skills.find((s) => {
    if (s.project && s.project !== project) return false;
    if (!paths.length) return phrasedIn(prompt, skillWords(s));
    const text = `${s.name} ${s.description}`.toLowerCase();
    return kinds.some((k) => text.includes(k));
  })?.name;
}

/** The skills a session in `cwd` loads from disk: its project's `.claude/skills/` and the user's own. */
export async function installedSkills(cwd?: string, userHome = homedir()): Promise<ExistingSkill[]> {
  const user = process.env.WATCHFUL_CLAUDE_SKILLS?.split(":")[0] ?? join(userHome, ".claude", "skills");
  const root = repoRoot(cwd, userHome) ?? cwd;
  const own = root ? await existingSkills([join(root, ".claude", "skills")]) : [];
  return [...own.map((s) => ({ ...s, project: repoName(cwd, userHome) })), ...(await existingSkills([user]))];
}

/** Every project skill of the repos these sessions ran in. */
export async function projectSkills(sessions: Session[]): Promise<ExistingSkill[]> {
  const cwds = new Map<string, string>();
  for (const s of sessions) {
    const root = repoRoot(s.cwd);
    if (root && !cwds.has(root)) cwds.set(root, s.cwd!);
  }
  const out: ExistingSkill[] = [];
  for (const [root, cwd] of cwds) {
    const found = await existingSkills([join(root, ".claude", "skills")]);
    out.push(...found.map((s) => ({ ...s, project: repoName(cwd) })));
  }
  return out;
}

export async function existingSkills(roots?: string[]): Promise<ExistingSkill[]> {
  const home = homedir();
  const dirs = roots ?? (process.env.WATCHFUL_CLAUDE_SKILLS
    ? process.env.WATCHFUL_CLAUDE_SKILLS.split(":")
    : [join(home, ".claude", "skills"), join(home, ".claude", "plugins", "cache"), join(home, ".claude", "commands")]);
  const out: ExistingSkill[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 6) return;
    let entries: string[] = [];
    try { entries = await readdir(dir); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e);
      if (e === "SKILL.md" || (dir.endsWith("commands") && e.endsWith(".md"))) {
        try {
          const text = await readFile(p, "utf8");
          const name = /^name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? basename(dir);
          const description = /^description:\s*(.+)$/m.exec(text)?.[1]?.trim() ??
            text.split("\n").find((l) => l.trim() && !l.startsWith("#") && !l.startsWith("---"))?.trim() ??
            "";
          out.push({ name, description, path: p });
        } catch { /* skip */ }
      } else if (!e.startsWith(".") && e !== "node_modules") await walk(p, depth + 1);
    }
  }
  for (const d of dirs) await walk(d, 0);
  return out;
}

/** The words of a skill's name and description, which lists what triggers it. */
export const skillWords = (s: Pick<ExistingSkill, "name" | "description">): Set<string> =>
  new Set(`${s.name} ${s.description}`.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3));

/** Whether one prompt is phrased in a skill's words: 2 or more content words, two thirds of them the skill's. */
export function phrasedIn(prompt: string, words: Set<string>): boolean {
  const cw = [...contentWords(prompt)];
  return cw.length >= 2 && cw.filter((w) => words.has(w)).length * 3 >= cw.length * 2;
}

/** True when most examples are phrased in the skill's own description. */
function inDescription(examples: string[], s: ExistingSkill): boolean {
  const sw = skillWords(s);
  return examples.filter((e) => phrasedIn(e, sw)).length * 2 > examples.length;
}

export function matchExisting(c: SkillCandidate, skills: ExistingSkill[]): string | undefined {
  const words = new Set(c.name.split("-").concat(nameFor(c.examples).split("-")).filter((w) => w.length >= 4));
  for (const s of skills) {
    if (c.kind === "prompt" && inDescription(c.examples, s)) return s.name;
    const nameWords = new Set(s.name.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 4));
    const sw = new Set(`${s.name} ${s.description}`.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 4));
    const inName = [...words].some((w) => nameWords.has(w));
    const inter = [...words].filter((w) => sw.has(w)).length;
    if (inName && inter >= 2 && inter / Math.max(1, words.size) >= 0.5) return s.name;
  }
  return undefined;
}
