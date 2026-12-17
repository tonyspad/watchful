/**
 * claude.ai connectors a project loads and does not use (ADR-0061): the count per project from the daily scan,
 * the offer it parks, and the settings write a yes saves, with its undo. Reads keys from settings files, never a
 * value; writes only the project's `.claude/settings.local.json`, and only on the user's yes.
 */
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { connectorName, type Session } from "../model/session.js";
import { saveFix, settingKeyFor, undoFix } from "../fixes/index.js";
import { parse } from "../fixes/askrules.js";
import { connectorSeen } from "../offers/text.js";
import { answerOffer } from "../offers/answer.js";
import { isOpen, listOffers, readOffer, save, slug, type ConnectorUse, type Offer } from "../offers/store.js";
import { repoRoot } from "../util/repo.js";

/** The settings key that turns off the connectors Claude Code fetches itself. */
export const CONNECTORS_KEY = "disableClaudeAiConnectors";
/** An offer needs this many sessions with connectors in the scan's days (ADR-0061 item 2)... */
export const MIN_SESSIONS = 10;
/** ...and fewer than one connector call per this many of them. */
export const SESSIONS_PER_CALL = 20;

export interface ProjectConnectors extends ConnectorUse {
  /** The project's top folder. */
  root: string;
}

/**
 * Per project, the claude.ai connectors that loaded and the calls made to them. Sessions are counted from main
 * transcripts; calls from subagents too. A session outside a git repo has no project and is left out.
 */
export function connectorUse(sessions: Session[], home = homedir()): ProjectConnectors[] {
  const by = new Map<string, ProjectConnectors>();
  for (const s of sessions) {
    const root = repoRoot(s.cwd, home);
    if (!root) continue;
    const p = by.get(root) ?? { root, names: [], calls: {}, sessions: 0, total: 0 };
    by.set(root, p);
    if (!s.file.isSubagent) {
      p.total++;
      if (s.connectors.length) p.sessions++;
    }
    for (const n of s.connectors) if (!p.names.includes(n)) p.names.push(n);
    for (const c of s.toolCalls) {
      const n = c.name.startsWith("mcp__claude_ai_") ? connectorName(c.name) : undefined;
      if (n) p.calls[n] = (p.calls[n] ?? 0) + 1;
    }
  }
  return [...by.values()].filter((p) => p.names.length).sort((a, b) => b.sessions - a.sessions);
}

const callCount = (c: ConnectorUse): number => Object.values(c.calls).reduce((a, b) => a + b, 0);

/** Whether a project's connectors are worth an offer (ADR-0061 item 2). */
export const worthOffer = (c: ConnectorUse): boolean =>
  c.sessions >= MIN_SESSIONS && callCount(c) * SESSIONS_PER_CALL < c.sessions;

/** Whether any settings file the project reads already turns the connectors off (ADR-0061 item 4). */
export async function connectorsOff(root: string, userHome = homedir()): Promise<boolean> {
  const files = [
    join(root, ".claude", "settings.json"),
    join(root, ".claude", "settings.local.json"),
    join(userHome, ".claude", "settings.json"),
  ];
  for (const f of files) {
    const s = parse(await readFile(f, "utf8").catch(() => null));
    if (s?.[CONNECTORS_KEY] === true) return true;
  }
  return false;
}

const offerId = (root: string) => `connectors-${slug(basename(root))}`;

/**
 * Park an offer for each project worth one. An open offer has its counts refreshed; an answered one is not parked
 * again. Returns the ids newly parked.
 */
export async function parkConnectorOffers(
  home: string,
  projects: ProjectConnectors[],
  now = new Date(),
  userHome = homedir(),
): Promise<string[]> {
  const offers = await listOffers(home);
  const added: string[] = [];
  for (const p of projects) {
    if (!worthOffer(p) || (await connectorsOff(p.root, userHome))) continue;
    const { root, ...use } = p;
    const why = `${connectorSeen(use)}, last 30 days.`;
    const known = offers.find((o) => o.connectors && o.project === root);
    if (known) {
      if (isOpen(known)) await save(home, { ...known, why, connectors: use });
      continue;
    }
    const taken = new Set(offers.map((o) => o.id));
    let id = offerId(root);
    for (let n = 2; taken.has(id); n++) id = `${offerId(root)}-${n}`;
    const at = now.toISOString();
    const o: Offer = {
      schemaVersion: 1, id, project: root, text: `Turn off claude.ai connectors in ${basename(root)}`, why,
      approvedAt: at, parkedAt: at, status: "parked", shown: [], connectors: use,
    };
    await save(home, o);
    offers.push(o);
    added.push(id);
  }
  return added;
}

/** Whether git ignores the file; undefined outside a repo or without git. */
function ignored(root: string, file: string): boolean | undefined {
  try {
    execFileSync("git", ["-C", root, "check-ignore", "-q", file], { stdio: "ignore" });
    return true;
  } catch (e) {
    return (e as { status?: number }).status === 1 ? false : undefined;
  }
}

/** The user's yes to a connector offer: set the key in the project's local settings, and save the answer. */
export async function turnOffConnectors(home: string, id: string, now = new Date()): Promise<string> {
  const o = await readOffer(home, id);
  if (!o?.connectors) return `No connector offer has the id ${id}. Run: watchful offer list`;
  const file = join(o.project, ".claude", "settings.local.json");
  const plan = await settingKeyFor(file, CONNECTORS_KEY);
  if (plan.empty === "unreadable") {
    return `${file} is not readable as JSON, so nothing was changed. Next: fix that file, then run this again.`;
  }
  if (plan.empty === "already") {
    await answerOffer(home, id, "yes", "already off", now);
    return `claude.ai connectors are already off in ${basename(o.project)} (${file}). Nothing was changed.`;
  }
  const applied = await saveFix(plan, now);
  await answerOffer(home, id, "yes", undefined, now);
  await save(home, { ...(await readOffer(home, id))!, applied });
  const git = ignored(o.project, file);
  return [
    `Turned off claude.ai connectors for ${basename(o.project)}, from its next session.`,
    `  Saved: "${CONNECTORS_KEY}": true in ${file}`,
    ...(git === false ? ["  Git does not ignore this file: commit it only if everyone on the project wants it."] : []),
    `  To turn them back on: /watchful:undo ${id}`,
  ].join("\n");
}

/** Every connector write still in force, by its offer id. */
export async function connectorFixes(home: string): Promise<Offer[]> {
  return (await listOffers(home)).filter((o) => o.connectors && o.applied && !o.applied.undoneAt);
}

/** Undo a connector write; undefined when `id` is not one. An undo counts as a no (ADR-0061 item 5). */
export async function undoConnectors(home: string, id: string, now = new Date()): Promise<string | undefined> {
  const o = await readOffer(home, id);
  if (!o?.connectors || !o.applied || o.applied.undoneAt) return undefined;
  const r = await undoFix(o.applied);
  if (!r.ok) return r.why;
  await save(home, {
    ...o,
    status: "refused",
    answer: { at: now.toISOString(), reply: "no", note: "undone" },
    applied: { ...o.applied, undoneAt: now.toISOString() },
  });
  return `Undone. claude.ai connectors load again in ${basename(o.project)} from its next session.`;
}

/** `watchful connectors`: the table, most sessions first. */
export function renderConnectors(projects: ProjectConnectors[], days: number): string {
  if (!projects.length) {
    return `No claude.ai connectors loaded in any project's sessions in the last ${days} days ` +
      "(connectors the desktop app delivers itself are not counted).";
  }
  const rows = projects.map((p) => {
    const mark = worthOffer(p) ? "  offer" : "";
    return `  ${basename(p.root).padEnd(24)} ${connectorSeen(p)}${mark}`;
  });
  return [
    `claude.ai connectors by project, last ${days} days ("offer": Watchful offers to turn them off there):`,
    ...rows,
  ].join("\n");
}
