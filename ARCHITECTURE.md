# Architecture

For an engineer reading, reviewing or changing Watchful. The README says what it does for a user; this page
says how it is built. Every path and constant named here is checked by `test/architecture.test.ts`.

## In short

- Watchful is a Claude Code plugin: 5 hooks, 11 skills, 1 agent and a command-line program they all call.
- The program is TypeScript in `src/`, compiled to plain JavaScript in `plugin/lib/`. It has no runtime
  dependencies, starts no background service, and makes no network call.
- It reads Claude Code's session transcripts and writes its own folder, `~/.watchful/`.
- Most of what it does uses no model: hooks count and compare, then print a short note. A review is the one
  path that uses a model, and it runs in the user's own Claude Code session.

## How one call runs

A hook (`plugin/hooks/hooks.json`) or a skill (`plugin/skills/`) runs the launcher `plugin/bin/watchful`, a
shell script that finds Node.js and starts `plugin/lib/cli.js`, the compiled `src/cli.ts`. The command switch
at the end of that file calls one function in one folder below. Each command reads transcripts or
`~/.watchful/`, prints its answer, and exits. Nothing stays running, except one detached copy of the same
program that the first session of a day starts for the daily scan.

## Hooks

The hook set is built from `src/hook/config.ts` and shipped as `plugin/hooks/hooks.json`. No hook can block a
tool call or a prompt: the program never exits with the blocking code (2), and a failure inside a hook
prints nothing.

| Event | Runs | Timeout | What it does |
|---|---|---|---|
| SessionStart (startup, clear) | waits | 5 s | Shows the first-run line, points at a fresh handoff note, moves out-of-date handoff notes, starts the daily scan in a detached process when the last one is a day old. |
| UserPromptSubmit | waits | 3 s | Reads the new part of the transcript and shows at most one note (below). |
| PostToolUse | in the background | 2 s | Updates the session's counts and writes flags to the activity log. Prints nothing. |
| PostToolUseFailure | in the background | 2 s | The same, for a call that failed. |
| Stop | in the background | 2 s | Writes one summary line to the activity log. |

One hook call takes about 0.08 s on the machine it was measured on (2026-12-16, 6 calls against a 101 MB
transcript, after a first call of 0.25 s). Each call reads only the transcript lines added since the last one
(`src/hook/state.ts`).

## What can enter Claude's context

A hook can show a line to the user only (`systemMessage`, no tokens) or add text Claude reads
(`additionalContext`). Only SessionStart and UserPromptSubmit add text, at most one note per prompt, and only
when its condition holds. Sizes were measured on 2026-12-16 with the longest inputs the code allows; tokens are
characters divided by 3.5.

| Note | When | Characters | About tokens |
|---|---|---|---|
| Resume pointer | A session starts or is cleared and a handoff note for the folder is fresh | about 500 | 140 |
| Handoff recommendation | The session re-sends 2.5 times a fresh session's context; again only after it grows 1.5 times more | 736 to 827 | 210 to 240 |
| Skill offer | A prompt starts a routine the user repeats and no skill covers; at most 3 showings | 589 | 170 |
| Connector offer | A project loads claude.ai connectors it rarely calls; at most 2 showings | 856 | 245 |
| Parked change | A change approved in another project is waiting for this one; at most 2 showings | 799 to 1,577 | 230 to 450 |
| Week review offer | Once a week at a session's first prompt | 208 to 321 | 60 to 90 |

The model-fit note, the weekly numbers and the note about moved handoff files are shown to the user only.

The always-on cost is the text Claude Code loads for every session: the descriptions of the skills and the
agent. Ten of the 11 skills set `disable-model-invocation`, so only `plugin/skills/review/SKILL.md` and
`plugin/agents/reviewer.md` put a description in front of the model. `claude plugin details watchful` prints
Claude Code's own estimate.

## One command, traced: `/watchful:week`

1. The user types `/watchful:week`. `plugin/skills/week/SKILL.md` sets `context: fork` and
   `agent: watchful:reviewer`, and holds one inline command.
2. Claude Code runs that command before any model sees the skill:
   `watchful review-input --week --session <id>`, with the user's words on standard input.
3. `src/cli.ts` calls `reviewInput` in `src/review/input.ts`.
4. `digestWeek` in `src/digest/index.ts` reads the last 7 days of transcripts through `src/transcript/index.ts`
   and `src/model/session.ts`. No model is involved.
5. `src/digest/render.ts` writes the week as text within a token budget (`MAX_TOKENS`), and a few sessions in
   full. `src/review/input.ts` adds what earlier reviews said and how the user rated them, risk lines counted
   from the activity log (`src/review/risk.ts`), and checks of each project folder made with `git`
   (`src/review/structure.ts`).
6. The review is saved as waiting in `~/.watchful/reviews/self/` (`src/review/store.ts`). Secret-shaped text is
   replaced (`redactSecrets` in `src/analysis/command.ts`), and the text is printed.
7. That text is the task of the forked agent `plugin/agents/reviewer.md`, which has the Read tool only and
   uses the session's model. Its report appears in the chat.
8. `/watchful:mark` later reads the report back from the agent's transcript, saves the user's rating, and on a
   yes writes the one rule or fix the review offered (`src/review/marks.ts`, `src/fixes/index.ts`).

## Code map

| Folder in `src/` | What it does |
|---|---|
| `cli.ts` | The command switch: one small function per command. Start reading here. |
| `transcript` | Reads Claude Code's session files (JSONL). Never writes them. |
| `model` | Turns transcript records into a session (turns, tool calls, tokens), plus token prices. |
| `hook` | What runs during a session: the live flags, the handoff recommendation, the model-fit note, resuming from a handoff note, moving out-of-date notes away, and the hook set the plugin ships. |
| `firstrun` | What a session start does: the first-run line, and starting the daily scan. |
| `scan` | The daily scan: runs `routines` over recent sessions and saves the result. |
| `tidy` | Run by the daily scan: keeps `~/.watchful` private to the user and deletes session state and scan reports older than 30 days. |
| `routines` | Finds prompts and workflows the user repeats that could become a skill. |
| `connectors` | The claude.ai connectors each project loads and calls, the offer to turn unused ones off, and the settings write a yes saves. |
| `offers` | Things saved to offer the user later: a skill for a routine, or a change that belongs to another project. Also the blind pick made before a skill is kept. |
| `digest` | Builds what a review reads, with no model: each prompt and the work it caused, and the week's counts. |
| `review` | The session and week reviews: the reviewer's input, the saved report, the user's marks, the follow-ups a week review carries, and the review as a page. |
| `fixes` | Changes Watchful writes into the user's files on a yes (a rule, a file map, an "ask first" setting), each with an undo. |
| `analysis` | Rules that sort a shell command by risk (destructive, sends data out, touches secrets), and the replacement of secret-shaped text. |
| `audit` | The activity log of what Watchful flagged, offered and moved. |
| `feedback` | The user's notes on Watchful and the file `/watchful:share` writes. |
| `off`, `quiet` | The kill switch, and the pause for in-chat notes. |
| `util` | Small shared helpers: files, text, dates, flags, git repo names, processes, and where Watchful's data lives. |

Things to know before changing code:

- **Build.** `npm run build:plugin` compiles `src/` into `plugin/lib/`, writes `plugin/hooks/hooks.json`, and
  saves a hash of the sources in `plugin/lib/.source-hash`. `plugin/lib/` is in git because an install runs no
  build. `npm run check` fails when `plugin/lib/` is older than `src/`, so rebuild before every commit that
  touches `src/`.
- **Two folder pairs import each other:** `hook` and `review`, `hook` and `digest`. No file imports itself in a
  loop, so nothing breaks at load.
- **Some code reads files only earlier versions wrote.** It is kept so those files still work; its comments
  say so.
- **Tests** are named for what they cover: `test/<folder>.test.ts` for a folder, `test/<folder>-<file>.test.ts`
  for one file in it. `test/capabilities.test.ts` pins what the code is able to do (see `SECURITY.md`).
- **Style and review rules:** `docs/code-style.md`.

## Files under `~/.watchful/`

Every file is mode 0600 and every folder 0700 (`src/util/fs.ts`). `$WATCHFUL_HOME` moves the folder.

| Path | What it holds | Kept for |
|---|---|---|
| `state/<session>.json` | Counts for one session: turns, tokens, and each repeated tool call as a hash of its input (at most 500). No command text. | 30 days |
| `state/baseline.json` | Fresh-session context sizes the handoff note compares against. | Kept |
| `reports/scan-<date>.json` | The daily scan: routines with no skill, with example prompts. | 30 days |
| `audit/<day>.jsonl` | The activity log: what Watchful flagged, offered and moved, with up to 140 characters of the command behind a flag, secret-shaped text replaced. | Kept |
| `reviews/self/` | One file per review: what was asked, the report, the user's rating, what became of the offered rule. | Kept |
| `offers/` | Skill offers and changes parked for another project, with each showing and answer. | Kept |
| `handoffs/` | Handoff notes Claude wrote, and `written.jsonl`, the list of handoff notes Watchful saw Claude write. | Moved to `trash/` 7 days after the last change |
| `trash/handoffs/` | Moved handoff notes. | 30 days |
| `fixes/calls.json` | A cache of commands and the first 4,000 characters of their results, secret-shaped text replaced, read when a fix is built. | Rewritten on each use |
| `threads/` | Fixes approved in an earlier version, kept so `/watchful:undo` still works. | Kept |
| `feedback/` | The user's notes on Watchful and the file `/watchful:share` writes. | Kept |
| `pages/` | A review written as an HTML page for `/watchful:page`. | Kept |
| `logs/` | Output of the detached daily scan. | Kept |
| `week.json`, `modelfit.json`, `quiet.json`, `first-run.json`, `off`, `no-node` | Small state: the week's counts, showings of the model-fit note, the pause, the first run, the kill switch, the day a missing Node.js was last reported. | Kept |

Deleting the whole folder is safe: reviews and ratings are lost, and everything else is rebuilt from the
transcripts.

## Tunables

Every threshold is a named constant. Changing one means editing the file and running `npm run build:plugin`;
there is no configuration file yet.

| Constant | File | What it controls |
|---|---|---|
| `HANDOFF` | `src/hook/handoff.ts` | When the handoff recommendation fires: 2.5 times the fresh-session context, and again only after 1.5 times more growth. |
| `DEFAULT_THRESHOLDS` | `src/hook/thresholds.ts` | When a call is flagged in the activity log: the same input failing 3 times, repeated 4 times, or a result over 50,000 bytes. |
| `CARRY` | `src/hook/thresholds.ts` | The one flag for a long, heavy session: 300,000 tokens of context and 200 turns. |
| `FIT` | `src/hook/thresholds.ts` | When the model-fit note fires: 5 or more requests, all chat or document work on a top model, and a switch that pays back within 5 more requests. Three ignored showings pause it for 10 days. |
| `HEAVY_TOOLS`, `PLAN_TOOLS`, `EDIT_TOOLS`, `PROSE_FILE` | `src/hook/thresholds.ts` | What the model-fit note counts as more than chat or document work: a shell, subagent, workflow or notebook call, planning, or a write to a file that is not prose. |
| `CHEAPER` | `src/model/pricing.ts` | The model the model-fit note compares against. |
| `RESUME_WINDOW_MS` | `src/hook/resume.ts` | How fresh a handoff note must be to be offered after `/clear`: 30 minutes. |
| `START_WINDOW_MS` | `src/hook/resume.ts` | The same for a new session: 1 day. |
| `SWEEP` | `src/hook/sweep.ts` | When an old handoff note is moved (7 days) and when a moved one is deleted (30 days). |
| `MAX_CALLS` | `src/hook/state.ts` | How many distinct tool calls one session's state remembers: 500. |
| `RETAIN_DAYS` | `src/tidy/index.ts` | How long session state and scan reports are kept: 30 days. |
| `RESCAN_MS` | `src/firstrun/index.ts` | How often the daily scan runs: once a day. |
| `HEAVY_CONTEXT` | `src/digest/index.ts` | The context size counted as "past 200k" in the weekly numbers. |
| `MAX_TOKENS` | `src/digest/render.ts` | The token budget for a review's input: 8,000 for a week's view. |
| `FULL_TOKENS` | `src/digest/render.ts` | The budget for one session shown in full: 6,000. |
| `FULL_SESSION_TOKENS` | `src/review/input.ts` | The budget for each session a week review scores in full: 4,000. |
| `MIN_WEEK_SESSIONS` | `src/review/input.ts` | A week review needs this many sessions: 3. |
| `DEADLINE_MS` | `src/offers/store.ts` | How long an offer waits before it is shown again: 7 days. |
| `MAX_SHOWN` | `src/offers/store.ts` | How many times a parked change is shown: 2. |
| `SKILL_MAX_SHOWN` | `src/offers/store.ts` | How many times a skill offer is shown: 3. |
| `PARK_MAX_CHARS` | `src/offers/store.ts` | The longest text and reason a parked change may carry: 500 and 300 characters. |
| `REVIEW_STOP_AFTER` | `src/offers/store.ts` | Week review offers left unanswered before the offer stops: 3. |
| `MIN_SESSIONS` | `src/connectors/index.ts` | Sessions a project needs before a connector offer: 10. |
| `SESSIONS_PER_CALL` | `src/connectors/index.ts` | A connector counts as unused below one call per this many sessions: 20. |
| `SECRET_PATTERNS` | `src/analysis/command.ts` | The key and token shapes that are flagged, and replaced before text is saved. |

To turn one feature off today: `/watchful:off` stops everything, `/watchful:quiet` pauses the notes, and
`/watchful:week off` stops the weekly offer. Removing a hook from `plugin/hooks/hooks.json` in a fork needs the
same change in `src/hook/config.ts`, because a test holds the two together.

## Environment variables

All four move a folder or file Watchful reads or writes. None changes behavior.

| Variable | Default | Read in |
|---|---|---|
| `WATCHFUL_HOME` | `~/.watchful` | `src/util/home.ts` |
| `WATCHFUL_CLAUDE_PROJECTS` | `~/.claude/projects` | `src/transcript/index.ts` |
| `WATCHFUL_CLAUDE_SKILLS` | `~/.claude/skills` (a colon-separated list is accepted) | `src/routines/installed.ts` |
| `WATCHFUL_CLAUDE_HISTORY` | `~/.claude/history.jsonl` | `src/routines/index.ts` |

## Commands for a maintainer

Skills call the same program a maintainer can run by hand: `plugin/bin/watchful <command>`, or
`npm run dev -- <command>` from source. Running it with no command lists them all. The ones useful when
testing:

| Command | What it prints |
|---|---|
| `digest --session <id>` or `digest --week` | What a review would read, with no model call. |
| `review-input --week` | The exact text handed to the reviewer agent. |
| `scan --days=30` | The daily scan, run now, and what it would offer. |
| `connectors --days=30` | The claude.ai connectors each project loads and calls. |
| `offer list` | Every saved offer and its answer. |
| `off`, `on` | The kill switch. |

Set `WATCHFUL_HOME` to a temporary folder to try any of them without touching real data.

## The numbers in code comments

Comments cite decisions as `ADR-0041 item 2`, and a few name a path under `docs/` other than
`docs/code-style.md`. Both point into the project's private design notes, which are not in this repository. Each
comment is written to stand on its own: the citation says where the reasoning was recorded, and nothing in the
code depends on it. Any decision record is available on request through the repository's issues.
