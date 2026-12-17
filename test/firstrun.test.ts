import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKFILL_GRACE_MS, FIRST_RUN_LINE, readFirstRun, RESCAN_MS, sessionStart } from "../src/firstrun/index.js";
import { turnOff } from "../src/off/index.js";

const home = () => mkdtemp(join(tmpdir(), "wf-first-"));

async function scanAt(h: string, when: Date): Promise<void> {
  await mkdir(join(h, "reports"), { recursive: true });
  const f = join(h, "reports", "scan-2026-10-01.json");
  await writeFile(f, "{}");
  await utimes(f, when, when);
}

describe("session start", () => {
  it("the first-run message names each thing Watchful does with its command or moment (ADR-0056 item 1)", () => {
    const lines = FIRST_RUN_LINE.split("\n");
    expect(lines[0]).toMatch(/^Watchful is on\. .* has no server of its own\./);
    expect(lines.filter((l) => l.startsWith("- "))).toHaveLength(4);
    for (const said of ["/watchful:week", "/watchful:review for the current session", "/watchful:skill", "handoff note", "/compact", "every week review", "/watchful:quiet", "/watchful:off"]) {
      expect(FIRST_RUN_LINE).toContain(said);
    }
    // Every command it names is one the plugin ships.
    for (const [, name] of FIRST_RUN_LINE.matchAll(/\/watchful:([a-z]+)/g)) expect(existsSync(join("plugin", "skills", name, "SKILL.md"))).toBe(true);
    expect(FIRST_RUN_LINE).not.toContain("\u2014");
  });

  it("shows the first-run line once and starts the backfill", async () => {
    const h = await home();
    const now = new Date("2026-10-07T09:00:00Z");
    expect(await sessionStart(h, now)).toEqual({ message: FIRST_RUN_LINE, job: "first-run" });
    expect((await readFirstRun(h))?.startedAt).toBe(now.toISOString());
    expect(await sessionStart(h, new Date(now.getTime() + 60_000))).toEqual({});
  });

  it("retries the scan when the backfill never finished", async () => {
    const h = await home();
    const now = new Date("2026-10-07T09:00:00Z");
    await sessionStart(h, now);
    expect(await sessionStart(h, new Date(now.getTime() + BACKFILL_GRACE_MS))).toEqual({ job: "scan" });
  });

  it("refreshes a scan older than a day, and leaves a fresh one alone", async () => {
    const h = await home();
    await writeFile(join(h, "first-run.json"), JSON.stringify({ startedAt: "2026-10-01T00:00:00Z", scannedAt: "2026-10-01T00:00:10Z" }));
    const now = new Date("2026-10-07T09:00:00Z");
    await scanAt(h, new Date(now.getTime() - RESCAN_MS + 60_000));
    expect(await sessionStart(h, now)).toEqual({});
    await scanAt(h, new Date(now.getTime() - RESCAN_MS));
    expect(await sessionStart(h, now)).toEqual({ job: "scan" });
  });

  it("does nothing while Watchful is off", async () => {
    const h = await home();
    await turnOff(h);
    expect(await sessionStart(h)).toEqual({});
    expect(await readFirstRun(h)).toBeNull();
  });
});
