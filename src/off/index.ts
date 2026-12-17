/**
 * The kill switch (ADR-0029). `watchful off` writes ~/.watchful/off; the hooks check it
 * and stand down, so every open session goes quiet on its next tool call with no edit to Claude's settings.
 * Fixes the user approved stay in place. `watchful on` removes the file. The plugin's `/watchful:off` and
 * `/watchful:on` are user-only skills that run these two commands (ADR-0035 item 4).
 */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pageFixes } from "../fixes/saved.js";
import { writeAtomic } from "../util/fs.js";

const offPath = (home: string) => join(home, "off");

interface OffState { at: string }

export const isOff = async (home: string): Promise<boolean> => existsSync(offPath(home));

interface OffResult {
  /** Fixes saved by Approve and not undone; they stay. */
  kept: string[];
}

/** Turn Watchful off. Fixes the user approved on the old page stay; their files are listed. */
export async function turnOff(home: string, now = new Date()): Promise<OffResult> {
  await writeAtomic(offPath(home), JSON.stringify({ at: now.toISOString() } satisfies OffState));
  return { kept: [...new Set((await pageFixes(home)).map((f) => f.applied.file))] };
}

export async function turnOn(home: string): Promise<boolean> {
  const was = await isOff(home);
  await rm(offPath(home), { force: true });
  return was;
}

/** What `watchful off` prints: what stays, and how to turn it back on. */
export function offMessage(r: OffResult): string {
  const lines = [
    "Watchful is off. It stopped watching your Claude sessions and adding notes to them.",
    r.kept.length
      ? `Fixes you approved stay in place (${r.kept.length}): ${r.kept.join(", ")}. ` +
        `Skills Watchful installed stay installed too.`
      : "Skills Watchful installed stay installed.",
    "Turn it back on: type /watchful:on in Claude.",
    "To remove Watchful entirely: /plugin uninstall watchful@watchful",
  ];
  return lines.join("\n");
}
