/** Child processes. */
import { execFile, spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { PRIVATE_FILE, privateDir } from "./fs.js";
import { isoDay } from "./time.js";
/** `execFile` as a promise of `{ stdout, stderr }`. */
export const run = promisify(execFile);
/** All of stdin as UTF-8. */
export async function readStdin() {
    const chunks = [];
    for await (const c of process.stdin)
        chunks.push(c);
    return Buffer.concat(chunks).toString("utf8");
}
/** Start `cmd args` detached, with output appended to `<home>/logs/<name>-<day>.log`. Returns the child's pid. */
export async function spawnDetached(home, name, cmd, args) {
    await privateDir(join(home, "logs"));
    const log = await open(join(home, "logs", `${name}-${isoDay()}.log`), "a", PRIVATE_FILE);
    try {
        const child = spawn(cmd, args, { detached: true, stdio: ["ignore", log.fd, log.fd], env: process.env });
        child.unref();
        return child.pid;
    }
    finally {
        await log.close();
    }
}
