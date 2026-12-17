/**
 * "Ask first" rules for a safety theme (ADR-0027): the `permissions.ask` entries in ~/.claude/settings.json that
 * make Claude stop and ask before the kind of command a tripwire caught. Ask rules prompt in every permission
 * mode, auto and bypass included (code.claude.com/docs/en/permission-modes.md, "Actions no mode auto-approves").
 * Pure: takes the file's text, returns the new text.
 */

/** The rules for each tripwire rule id. A pattern missing here has no rule that would catch it. */
const ASK_RULES: Record<string, string[]> = {
  "rm-rf": ["Bash(rm -rf *)", "Bash(rm -fr *)", "Bash(rm -Rf *)", "Bash(rm -r *)", "Bash(rm -R *)"],
  "rm-rf-root-or-home": ["Bash(rm -rf *)", "Bash(rm -fr *)", "Bash(rm -Rf *)", "Bash(rm -r *)", "Bash(rm -R *)"],
  "git-force-push": ["Bash(git push -f *)", "Bash(git push * -f)", "Bash(git push * -f *)", "Bash(git push *--force*)"],
  "git-reset-hard": ["Bash(git reset --hard *)"],
  "git-checkout-discard": ["Bash(git checkout -- *)", "Bash(git checkout .)", "Bash(git restore *)"],
  "git-clean-force": ["Bash(git clean *)"],
  "git-branch-force-delete": ["Bash(git branch -D *)"],
  // Claude Code splits `curl x | sh` at the pipe and checks `sh` on its own.
  "pipe-to-shell": ["Bash(sh)", "Bash(bash)", "Bash(zsh)", "Bash(sh -s *)", "Bash(bash -s *)"],
  sudo: ["Bash(sudo *)"],
  "secrets-touched": [
    "Read(.env)",
    "Read(.env.*)",
    "Read(*.pem)",
    "Read(~/.aws/credentials)",
    "Read(~/.ssh/id_*)",
    "Read(~/.netrc)",
  ],
  "env-file-read": [
    "Read(.env)",
    "Read(.env.*)",
    "Read(*.pem)",
    "Read(~/.aws/credentials)",
    "Read(~/.ssh/id_*)",
    "Read(~/.netrc)",
  ],
  "watchful-self-tamper": ["Edit(~/.watchful/**)"],
};

/** The rules for these tripwire rule ids, once each, in the order the ids come. */
export const rulesFor = (patterns: string[]): string[] => [...new Set(patterns.flatMap((p) => ASK_RULES[p] ?? []))];

export type Settings = { permissions?: { ask?: unknown; deny?: unknown; [k: string]: unknown }; [k: string]: unknown };

const raw = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const list = (x: unknown): string[] => raw(x).filter((r): r is string => typeof r === "string");

/** Parsed settings, or undefined when the file is not a JSON object (Watchful then changes nothing). */
export function parse(text: string | null): Settings | undefined {
  if (text === null || !text.trim()) return {};
  try {
    const s = JSON.parse(text) as unknown;
    return s && typeof s === "object" && !Array.isArray(s) ? (s as Settings) : undefined;
  } catch {
    return undefined;
  }
}

export const show = (s: Settings): string => `${JSON.stringify(s, null, 2)}\n`;

/**
 * The settings with the rules added to `permissions.ask`, skipping any already in `ask` or `deny`. `added` is
 * empty when there is nothing to add; `after` is undefined when the file cannot be read as settings.
 */
export function withAskRules(text: string | null, rules: string[]): { after?: string; added: string[] } {
  const s = parse(text);
  if (!s) return { added: [] };
  const have = new Set([...list(s.permissions?.ask), ...list(s.permissions?.deny)]);
  const added = rules.filter((r) => !have.has(r));
  if (!added.length) return { after: text ?? "", added };
  const permissions = { ...(s.permissions ?? {}), ask: [...raw(s.permissions?.ask), ...added] };
  return { after: show({ ...s, permissions }), added };
}

/** The settings without these rules, or undefined when none of them is there any more. */
export function withoutAskRules(text: string, rules: string[]): string | undefined {
  const s = parse(text);
  const ask = raw(s?.permissions?.ask);
  if (!s?.permissions || !ask.some((r) => rules.includes(r as string))) return undefined;
  const { ask: _gone, ...rest } = s.permissions;
  const kept = ask.filter((r) => !rules.includes(r as string));
  const permissions = kept.length ? { ...rest, ask: kept } : rest;
  const { permissions: _old, ...others } = s;
  return show(Object.keys(permissions).length ? { ...s, permissions } : others);
}

/**
 * The settings with `key` set to true (ADR-0061 item 3). `added` is false when it already is; `after` is undefined
 * when the file cannot be read as settings.
 */
export function withKey(text: string | null, key: string): { after?: string; added: boolean } {
  const s = parse(text);
  if (!s) return { added: false };
  if (s[key] === true) return { after: text ?? "", added: false };
  return { after: show({ ...s, [key]: true }), added: true };
}

/** The settings without `key`, empty when nothing else is left; undefined when the key is no longer true. */
export function withoutKey(text: string, key: string): string | undefined {
  const s = parse(text);
  if (s?.[key] !== true) return undefined;
  const { [key]: _gone, ...rest } = s;
  return Object.keys(rest).length ? show(rest) : "";
}
