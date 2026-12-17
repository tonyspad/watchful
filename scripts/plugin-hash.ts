/** The hash that says whether plugin/lib matches src (scripts/plugin-build.ts, test/plugin.test.ts). */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export const HASH_FILE = "lib/.source-hash";
/** Files the compiled code reads beside itself, at the same path under plugin/. None today. */
export const LIB_ASSETS: string[] = [];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return files(join(dir, e.name));
    return e.name.endsWith(".ts") ? [join(dir, e.name)] : [];
  });
}

export function sourceHash(root: string): string {
  const h = createHash("sha256");
  for (const f of [...files(join(root, "src")).sort(), join(root, "tsconfig.json"), ...LIB_ASSETS.map((a) => join(root, a))]) {
    h.update(relative(root, f)).update("\0").update(readFileSync(f)).update("\0");
  }
  return h.digest("hex");
}
