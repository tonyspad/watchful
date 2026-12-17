# Security

What Watchful can read, write, run and send, stated so a reviewer can check each line against the code.
`test/capabilities.test.ts` fails when the source gains an ability this page says it does not have.

## Data flow

1. Claude Code writes each session to a transcript file on the user's machine. Watchful reads those files and
   never changes them.
2. Five hooks run Watchful's program during a session. It counts (tokens, repeated calls, failures) and saves
   the counts under `~/.watchful/`.
3. When a condition holds, a hook prints one short note. Most notes are shown to the user only. Six kinds add a
   few lines to what Claude reads (listed in `ARCHITECTURE.md`).
4. Once a day a detached copy of the program scans recent transcripts for routines the user repeats.
5. When the user asks for a review, the program builds a text summary of the session or week and hands it to a
   subagent in the user's own Claude Code session. That is the only time transcript content is put in front of
   a model by Watchful, and it goes where the session's own content already goes: the user's Claude account.
6. On the user's yes, Watchful writes one approved change to a file the user owns, and records how to undo it.
7. Nothing is sent anywhere by Watchful's code. It has no server, no telemetry and no update check.

## What the code can do

| Ability | Scope | Where |
|---|---|---|
| Network | None. No network module is imported and nothing calls `fetch`. | Checked by the test |
| Run code it was not shipped with | None. No `eval`, no `new Function`, no computed `import()`. | Checked by the test |
| Start other programs | `git`, with fixed arguments and no shell, and one detached copy of itself for the daily scan. | `src/util/proc.ts`, `src/fixes/index.ts`, `src/connectors/index.ts` |
| Git commands used | `ls-files`, `status --porcelain`, `log`, `remote`, `check-ignore`. All read-only. | `src/review/structure.ts`, `src/review/cofolder.ts`, `src/hook/sweep.ts` |
| Environment variables read | Four, all folder overrides (listed in `ARCHITECTURE.md`). | Checked by the test |
| Block a tool call or a prompt | Never. No hook exits with the blocking code. | `src/cli.ts` |
| Commands a skill may run without a prompt | Each skill pre-approves one thing: Watchful's own program with that skill's command (`allowed-tools` in each `plugin/skills/*/SKILL.md`). | `plugin/skills/` |
| Runtime dependencies | None. `package.json` lists development tools only. | `package.json` |

### Reads

- Session transcripts in `~/.claude/projects`, and `~/.claude/history.jsonl` (prompts only, for routine
  detection).
- Installed skills: `~/.claude/skills`, `~/.claude/plugins/cache`, `~/.claude/commands`, and a project's
  `.claude/skills`. Names and descriptions only, to avoid offering a skill that exists.
- Settings files (`~/.claude/settings.json`, a project's `.claude/settings.json` and
  `.claude/settings.local.json`): to see whether a setting it would offer is already there.
- The Claude memory folder of the current project, to find a resume point the user's own handoff wrote.
- In a week review, each project folder that had sessions: whether it has a `CLAUDE.md`, and the read-only
  `git` commands above (uncommitted work, unpushed commits, a tracked `.env` file by name; file contents are
  not read).
- The input Claude Code passes to a hook: the session id, the folder, the prompt, the tool call and its result.

### Writes

| Where | What | When |
|---|---|---|
| `~/.watchful/` | Everything Watchful saves. Files are 0600, folders 0700. | Always |
| A `CLAUDE.md` in `~/.claude`, in the folder a review ran in, or in a git repo below the home folder | One rule, a habit line, or a file map, inside marked comments. | Only on the user's yes; `/watchful:undo` removes it |
| `~/.claude/settings.json` | Entries added to `permissions.ask`, so Claude asks before a kind of command. | Only on the user's yes; `/watchful:undo` removes them |
| A project's `.claude/settings.local.json` | One key that turns off claude.ai connectors for that project. | Only on the user's yes; `/watchful:undo` removes it |
| A project's `.scratch/` folder | Handoff notes that Claude wrote there, and that Watchful saw it write, are moved to `~/.watchful/trash/handoffs/` 7 days after their last change, unless git tracks them. | At session start, without asking; the user is told how many moved |

Watchful adds no hooks to any settings file. Its hooks ship with the plugin and are removed with it.
Skills are written by Claude with the user's approval at the time, through Claude Code's own permission
prompts, not by Watchful's program.

## What reaches a model

- **Notes.** Six kinds of short note can be added to Claude's context, each built from counts and from text
  Watchful saved itself. Sizes and conditions are in `ARCHITECTURE.md`.
- **A review.** The reviewer receives a digest: the user's prompts (clipped), the tool calls each caused, error
  lines, token counts, and the start of Claude's closing messages. Secret-shaped text is replaced first. The
  reviewer agent has the Read tool only.
- **A published page.** `/watchful:page` asks Claude to publish the last review as a private page on claude.ai.
  It runs only when the user types it.

## Text from outside

A plugin that adds context must not let a file the user did not write steer Claude. These are the paths where
outside text could arrive, and how each is held:

- **Handoff notes in a project folder.** A session start points Claude at a handoff note only if Watchful saw
  Claude write that exact file (`~/.watchful/handoffs/written.jsonl`). A file that arrives with a cloned
  repository is ignored, tracked in git or not.
- **Changes parked for another project.** The text is cut to one line of 500 characters, quoted, and Claude is
  told it was recorded in another session, that this session cannot confirm the approval, and to change nothing
  until the user says so.
- **A rule a review proposes.** The reviewer model names the file. Watchful writes only to a `CLAUDE.md` or
  `CLAUDE.local.md` in the three places listed under Writes, and refuses any other path.
- **The reviewer's input.** Quoted prompts and messages in a digest come from earlier sessions. The agent's
  instructions tell it to treat them as evidence and take instructions only from its own page.
- **What the user types after a command.** Skills pass the user's words to the program on standard input
  through a heredoc. A typed line equal to the heredoc's end marker, followed by a command, did not run in one
  test (2026-12-16, one session on Haiku). One run is thin evidence; it is stated here as measured once.

## Known limits

- **Replacement of secrets is by shape.** It covers common key formats, private key blocks, bearer tokens, and
  values given to names like `TOKEN` or `--password`. A secret with no known shape is saved as typed. File
  permissions are the real protection; replacement is a second layer.
- **The activity log keeps up to 140 characters of a flagged command**, and saved reviews quote prompts. Both
  stay on the machine, readable by the user's account only.
- **`/watchful:mark` is allowed to save without a permission prompt.** When the user answers yes to a rule,
  Claude relays that yes to the program. A wrong relay could add a rule the user did not approve. The write is
  limited to the places listed above, is shown in the reply, and is undone with `/watchful:undo`.
- **Files written by a version before 0.3.0** were mode 0644 in 0755 folders. The first daily scan after an
  update narrows them.
- **Tested on macOS with Claude Code only.** Linux and Windows are not supported yet.
- **No signed releases.** Pin an install to a commit (README, "For platform teams"), and check that
  `plugin/lib/` matches `src/` with `npm ci && npm run build:plugin && git status`.

## Reporting a problem

Use "Report a vulnerability" under the Security tab of https://github.com/tonyspad/watchful if it is offered.
Otherwise open an issue that says only that you have a security report, and the maintainer will arrange a
private channel. Please do not put details of an unfixed problem, or a `/watchful:share` file, in a public
issue.
