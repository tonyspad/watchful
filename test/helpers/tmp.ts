import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One temp folder per test run: every os.tmpdir() in the workers lands inside it, and teardown removes it. */
export default function setup(): () => void {
  const dir = mkdtempSync(join(tmpdir(), "watchful-test-run-"));
  process.env.TMPDIR = dir;
  return () => rmSync(dir, { recursive: true, force: true });
}
