import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readDirJson, readJsonl, readJsonOr, writeAtomic } from "../src/util/fs.js";

let dir = "";
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});
const tmp = async () => (dir = await mkdtemp(join(tmpdir(), "watchful-fs-")));

describe("util/fs", () => {
  it("readJsonl skips a torn last line and blank lines", async () => {
    const f = join(await tmp(), "a.jsonl");
    await writeFile(f, '{"n":1}\n\n{"n":2}\n{"n":');
    expect(await readJsonl(f)).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("readJsonl of a missing file is empty", async () => {
    expect(await readJsonl(join(await tmp(), "none.jsonl"))).toEqual([]);
  });

  it("readDirJson skips a corrupt file and sorts by name", async () => {
    const d = await tmp();
    await writeFile(join(d, "b.json"), '{"id":"b"}');
    await writeFile(join(d, "a.json"), '{"id":"a"}');
    await writeFile(join(d, "c.json"), "{not json");
    await writeFile(join(d, "note.txt"), "ignored");
    expect(await readDirJson(d)).toEqual([{ id: "a" }, { id: "b" }]);
    expect(await readDirJson(join(d, "missing"))).toEqual([]);
  });

  it("writeAtomic creates parent dirs and readJsonOr falls back", async () => {
    const f = join(await tmp(), "x", "y.json");
    expect(await readJsonOr(f, { v: 0 })).toEqual({ v: 0 });
    await writeAtomic(f, '{"v":1}');
    expect(await readJsonOr(f, { v: 0 })).toEqual({ v: 1 });
  });
});

describe("util/args", () => {
  it("reads whole numbers and dates, and rejects anything else with the flag's name", async () => {
    const { dayFlag, flagValue, intFlag } = await import("../src/util/args.js");
    expect(intFlag(undefined, "--port", 7331)).toBe(7331);
    expect(intFlag("8080", "--port", 7331)).toBe(8080);
    expect(() => intFlag("abc", "--port", 7331)).toThrow('--port needs a whole number, got "abc"');
    expect(() => dayFlag("last week", "--since")).toThrow("--since needs a date");
    expect(flagValue(["--limit", "--now"], "--limit")).toBeUndefined();
  });
});
