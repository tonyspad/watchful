import { execFileSync } from "node:child_process";

const ISO = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
export const g = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync("git", ["-C", cwd, ...args], { env: { ...process.env, ...ISO, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...env }, encoding: "utf8" });
