/**
 * Build the plugin's compiled CLI (ADR-0035 item 2): `npm run build:plugin`. The plugin installs from git with no
 * build step, so plugin/lib is committed. It also writes plugin/hooks/hooks.json from the one hook set and a hash
 * of the sources, which a test compares so a stale plugin/lib fails `npm run check`.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pluginHooks } from "../src/hook/config.js";
import { HASH_FILE, LIB_ASSETS, sourceHash } from "./plugin-hash.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "plugin");
rmSync(join(plugin, "lib"), { recursive: true, force: true });
execFileSync(join(root, "node_modules", ".bin", "tsc"), ["-p", join(root, "tsconfig.json"), "--outDir", join(plugin, "lib")], { stdio: "inherit" });
for (const a of LIB_ASSETS) {
  mkdirSync(dirname(join(plugin, a)), { recursive: true });
  copyFileSync(join(root, a), join(plugin, a));
}
mkdirSync(join(plugin, "hooks"), { recursive: true });
writeFileSync(join(plugin, "hooks", "hooks.json"), `${JSON.stringify(pluginHooks(), null, 2)}\n`);
writeFileSync(join(plugin, HASH_FILE), `${sourceHash(root)}\n`);
console.log(`plugin/lib built (${sourceHash(root).slice(0, 12)})`);
