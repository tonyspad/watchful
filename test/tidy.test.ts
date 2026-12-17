import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RETAIN_DAYS, tidyHome, tidyLine } from "../src/tidy/index.js";
import { writeAtomic, writeUserFile } from "../src/util/fs.js";
import { DAY_MS } from "../src/util/time.js";

const now = new Date("2026-12-16T12:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY_MS);
const mode = async (p: string) => (await stat(p)).mode & 0o777;

/** A home as a version before 0.3.0 left it: folders 0755 and files 0644. */
async function oldHome(): Promise<string> {
  const home = join(await mkdtemp(join(tmpdir(), "wf-tidy-")), "home");
  for (const d of ["state", "reports", "reviews/self", "audit"]) await mkdir(join(home, d), { recursive: true, mode: 0o755 });
  return home;
}

async function file(path: string, when: Date, fileMode = 0o644): Promise<string> {
  await writeFile(path, "{}");
  await chmod(path, fileMode);
  await utimes(path, when, when);
  return path;
}

describe("the daily tidy", () => {
  it("makes everything under the home private, and keeps an owner's run bit", async () => {
    const home = await oldHome();
    const review = await file(join(home, "reviews", "self", "2026-12-01-1.json"), daysAgo(15));
    const tool = await file(join(home, "audit", "run.sh"), daysAgo(1), 0o755);
    const t = await tidyHome(home, now);
    expect(await mode(home)).toBe(0o700);
    expect(await mode(join(home, "reviews", "self"))).toBe(0o700);
    expect(await mode(review)).toBe(0o600);
    expect(await mode(tool)).toBe(0o700);
    expect(t.madePrivate).toBe(8); // six folders and two files
    expect((await tidyHome(home, now)).madePrivate).toBe(0);
  });

  it("deletes session state and scan reports past the keep period, and nothing else", async () => {
    const home = await oldHome();
    const gone = [
      await file(join(home, "state", "old-session.json"), daysAgo(RETAIN_DAYS + 1)),
      await file(join(home, "reports", "scan-2026-11-01.json"), daysAgo(RETAIN_DAYS + 15)),
    ];
    const kept = [
      await file(join(home, "state", "live-session.json"), daysAgo(RETAIN_DAYS - 1)),
      await file(join(home, "state", "baseline.json"), daysAgo(90)),
      await file(join(home, "reports", "scan-2026-12-15.json"), daysAgo(1)),
      await file(join(home, "reports", "notes.txt"), daysAgo(90)),
      await file(join(home, "reviews", "self", "2026-09-01-1.json"), daysAgo(106)),
      await file(join(home, "audit", "2026-09-01.jsonl"), daysAgo(106)),
    ];
    const t = await tidyHome(home, now);
    expect(t).toMatchObject({ state: 1, reports: 1 });
    expect(gone.some((p) => existsSync(p))).toBe(false);
    expect(kept.every((p) => existsSync(p))).toBe(true);
    expect(tidyLine(t)).toContain("deleted 1 session state files, deleted 1 scan reports (state and reports older than 30 days)");
    expect(tidyLine({ madePrivate: 0, state: 0, reports: 0 })).toBe("");
  });
});

describe("file modes", () => {
  it("writes Watchful's own files private, creating private folders", async () => {
    const home = join(await mkdtemp(join(tmpdir(), "wf-modes-")), "home");
    await writeAtomic(join(home, "offers", "x.json"), "{}");
    expect(await mode(home)).toBe(0o700);
    expect(await mode(join(home, "offers"))).toBe(0o700);
    expect(await mode(join(home, "offers", "x.json"))).toBe(0o600);
  });

  it("leaves a user's file with the mode it had", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wf-modes-"));
    const shared = await file(join(dir, "CLAUDE.md"), now, 0o644);
    const secret = await file(join(dir, "settings.local.json"), now, 0o600);
    await writeUserFile(shared, "# rules\n");
    await writeUserFile(secret, "{}\n");
    expect(await mode(shared)).toBe(0o644);
    expect(await mode(secret)).toBe(0o600);
  });
});
