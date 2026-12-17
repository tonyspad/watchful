/**
 * The Watchful hook set, which the plugin ships (ADR-0035). `npm run build:plugin` writes it to
 * plugin/hooks/hooks.json; Watchful adds no hook to ~/.claude/settings.json.
 */
type HookEntry = { type: "command"; command: string; timeout?: number; async?: boolean };
type HookGroup = { matcher?: string; hooks: HookEntry[] };

/** The hook events and their timing. `command` runs the CLI's `hook-run --watchful`. */
function hookSet(command: string): Record<string, HookGroup[]> {
  return {
    PostToolUse: [{ hooks: [{ type: "command", command, timeout: 2, async: true }] }],
    // PostToolUse fires only after a call succeeds; failures come here (code.claude.com/docs/en/hooks.md).
    PostToolUseFailure: [{ hooks: [{ type: "command", command, timeout: 2, async: true }] }],
    Stop: [{ hooks: [{ type: "command", command, timeout: 2, async: true }] }],
    // Synchronous: its stdout is added to Claude's context (the handoff recommendation). Fast, and exits 0 on any
    // failure.
    UserPromptSubmit: [{ hooks: [{ type: "command", command, timeout: 3 }] }],
  };
}

/**
 * The plugin's hooks/hooks.json (ADR-0035 item 3). The launcher finds node; the path is quoted for spaces.
 * SessionStart shows the first-run line and starts the backfill or a scan refresh in a detached process; it
 * cannot be async, so it returns in well under a second. It runs for new sessions and after /clear, where it
 * points Claude at a fresh handoff note (./resume.ts). One group per source: the docs list the sources
 * (code.claude.com/docs/en/hooks.md) but show no combined matcher.
 */
export function pluginHooks(): { hooks: Record<string, HookGroup[]> } {
  const bin = `"\${CLAUDE_PLUGIN_ROOT}/bin/watchful"`;
  return {
    hooks: {
      SessionStart: ["startup", "clear"].map((matcher) => ({
        matcher,
        hooks: [{ type: "command" as const, command: `${bin} session-start`, timeout: 5 }],
      })),
      ...hookSet(`${bin} hook-run --watchful`),
    },
  };
}
