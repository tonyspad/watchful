/**
 * Fixes approved on the local page, which has since been removed (ADR-0055 item 1). Kept for earlier installs. Each
 * one's old text is still in ~/.watchful/threads/<id>.json, so `/watchful:undo <id>` can put it back and
 * `/watchful:off` can list it.
 * Nothing writes a new file there; fixes approved since are kept on their review (src/review/marks.ts).
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJsonOr, writeAtomic } from "../util/fs.js";
import type { Applied } from "./index.js";

interface PageState { status?: string; applied?: Applied; [k: string]: unknown }

const dirOf = (home: string) => join(home, "threads");
const ID_RE = /^t[0-9a-f]{10}$/;

async function load(home: string, id: string): Promise<PageState | undefined> {
  if (!ID_RE.test(id)) return undefined;
  return readJsonOr<PageState | undefined>(join(dirOf(home), `${id}.json`), undefined);
}

/** Every page-era fix still in force, by its id. */
export async function pageFixes(home: string): Promise<{ id: string; applied: Applied }[]> {
  const ids = (await readdir(dirOf(home)).catch(() => [] as string[]))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -5))
    .sort();
  const out: { id: string; applied: Applied }[] = [];
  for (const id of ids) {
    const s = await load(home, id);
    if (s?.applied && !s.applied.undoneAt) out.push({ id, applied: s.applied });
  }
  return out;
}

/** Record that the fix was undone, keeping the rest of its state file as it was. */
export async function markUndone(home: string, id: string, at = new Date()): Promise<void> {
  const s = await load(home, id);
  if (!s?.applied) return;
  s.applied.undoneAt = at.toISOString();
  s.status = "dismissed";
  await writeAtomic(join(dirOf(home), `${id}.json`), JSON.stringify(s, null, 2));
}
