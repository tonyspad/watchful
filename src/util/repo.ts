/**
 * Which project a session belongs to, from its working directory. Nothing here assumes where a user keeps code:
 * the repo is the nearest folder with `.git` below the home folder, wherever it lives.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/** The display name for the home folder, which is not a project. */
export const HOME_PROJECT = "(home)";

/** The last folder of a cwd. */
function projectName(cwd?: string): string | undefined {
  if (!cwd) return undefined;
  const parts = cwd.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || undefined;
}

const roots = new Map<string, string | undefined>();

/** The top folder of the git repo a cwd is in, below the home folder; undefined outside one. */
export function repoRoot(cwd?: string, home = homedir()): string | undefined {
  if (!cwd) return undefined;
  const key = `${home}\u0000${cwd}`;
  if (roots.has(key)) return roots.get(key);
  let root: string | undefined;
  for (let dir = cwd.replace(/\/+$/, ""); dir && dir !== home && dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) {
      root = dir;
      break;
    }
  }
  roots.set(key, root);
  return root;
}

/** The repo a cwd belongs to, so a session in my-app/scripts/tools counts as my-app. None for the home folder. */
export function repoName(cwd?: string, home = homedir()): string | undefined {
  if (!cwd) return undefined;
  const root = repoRoot(cwd, home);
  if (root) return basename(root);
  return cwd.replace(/\/+$/, "") !== home ? projectName(cwd) : undefined;
}

/**
 * Claude Code's folder name for a path under `~/.claude/projects/`: every character outside [A-Za-z0-9] becomes
 * "-".
 */
export function claudeSlug(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * A session's project for display: its repo from the cwd, the home folder as "(home)". Without a cwd, the
 * transcript folder's name with the home folder's prefix removed, which can't tell "my-app" from "my/app".
 */
export function sessionProject(cwd: string | undefined, slug: string, home = homedir()): string {
  if (cwd) return repoName(cwd, home) ?? HOME_PROJECT;
  const prefix = claudeSlug(home);
  if (slug === prefix) return HOME_PROJECT;
  return slug.startsWith(`${prefix}-`) ? slug.slice(prefix.length + 1) : slug;
}
