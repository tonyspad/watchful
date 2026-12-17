/**
 * The daily scan: read the last 30 days of sessions and find the routines the user repeats with no skill
 * (src/routines/index.ts), and the claude.ai connectors each project loads and calls (src/connectors/index.ts).
 * The strongest routines are parked as skill offers (src/firstrun/index.ts). Read-only on
 * ~/.claude, no model. The saved file's date is how a session start knows a scan ran today.
 */
import { join } from "node:path";
import { buildSession, type Session } from "../model/session.js";
import { discoverTranscripts } from "../transcript/index.js";
import { detectSkillCandidates, type SkillCandidate } from "../routines/index.js";
import { connectorUse, type ProjectConnectors } from "../connectors/index.js";
import { writeAtomic } from "../util/fs.js";
import { DAY_MS } from "../util/time.js";

export interface ScanResult {
  generatedAt: string;
  sinceDays: number;
  corpus: { files: number; sessions: number };
  skillCandidates: SkillCandidate[];
  /** Per project, the claude.ai connectors that loaded and their calls (ADR-0061 item 1). */
  connectors: ProjectConnectors[];
}

/** Every transcript changed in the last `sinceDays` days, main and subagent, built as a session. */
export async function recentSessions(root: string, sinceDays = 30): Promise<Session[]> {
  const cutoff = Date.now() - sinceDays * DAY_MS;
  const files = (await discoverTranscripts(root)).filter((f) => f.mtimeMs >= cutoff);
  const sessions: Session[] = [];
  for (const f of files) sessions.push(await buildSession(f));
  return sessions;
}

export async function scan(root: string, sinceDays = 30): Promise<ScanResult> {
  const sessions = await recentSessions(root, sinceDays);
  const files = sessions.map((s) => s.file);
  return {
    generatedAt: new Date().toISOString(),
    sinceDays,
    corpus: { files: files.length, sessions: files.filter((f) => !f.isSubagent).length },
    skillCandidates: await detectSkillCandidates(sessions),
    connectors: connectorUse(sessions),
  };
}

/** Save the scan as ~/.watchful/reports/scan-<day>.json; returns its path. */
export async function writeScan(r: ScanResult, outDir: string): Promise<string> {
  const json = join(outDir, `scan-${r.generatedAt.slice(0, 10)}.json`);
  await writeAtomic(json, JSON.stringify(r, null, 2));
  return json;
}
