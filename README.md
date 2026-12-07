# Watchful

Watchful is a Claude Code plugin that helps you get better at building with Claude. It is made for vibe coders:
people who build software by directing Claude. It reviews your sessions, names the habits that cost you time and
tokens, and turns work you repeat into reusable skills. It runs inside Claude Code on your machine and has no
server of its own.

## What it does

Watchful's notes appear in your session on their own, at no token cost. The reviews are optional.

- **Keeps sessions affordable.** When a session grows large, a Watchful line says how much it re-sends on every
  call, and Claude recommends a handoff note or a `/compact` instruction.
- **Turns repeated work into skills.** When you repeat a routine, Watchful offers to make it a skill. You can
  also run `/watchful:skill` right after the work.
- **Shows your week in numbers.** Once a week: sessions and projects, how many sessions passed 200k tokens, how
  many were open at once, which project used the most tokens, and the split by model.
- **Reviews how you work with Claude, when you want it.** `/watchful:week` covers your last 7 days across
  every project and `/watchful:review` covers the current session. Each review reports what went well, one
  habit to change, and what to fix. A week review also checks your projects for risks, such as keys committed
  to git or a project with no backup.

## Install

1. Check the requirements. In a terminal, `node --version` should report 20 or later and `claude --version`
   2.1.275 or later. Without Node.js, Watchful shows one notice a day at session start and does nothing else.
2. Paste this into a Claude Code session:

   ```
   /plugin install watchful --marketplace tonyspad/watchful
   ```
   Or in a terminal: `claude plugin install watchful --marketplace tonyspad/watchful`
3. Start a new session. The first session opens with a message that begins "Watchful is on".

Watchful installs at the user level, so it is active in every project: the terminal, the desktop app and VS Code.

## Your first week

1. Work as usual. Watchful stays silent unless a session grows large or you repeat a routine.
2. After 7 days, a Watchful line shows your week in numbers and names the review commands with their cost.
3. To get a review, run `/watchful:week`, or `/watchful:week short` for a smaller one. It needs 3 sessions.
4. Rate the review: `/watchful:mark right`, or `/watchful:mark partly, it missed X`. Your rating shapes the next
   review.
5. Choose how the week review behaves from then on: `/watchful:week always` runs it every week without asking,
   and `/watchful:week off` stops the offer. The weekly numbers show either way.

## Commands

| Command | What it does |
|---|---|
| `/watchful:review` | Reviews the current session. |
| `/watchful:week` | Reviews your last 7 days across every project. Add `short` for a smaller review, `always` to get one every week, or `off` to stop the offer. |
| `/watchful:mark <your words>` | Records your rating of the last review. A yes applies the rule or fix it proposed. |
| `/watchful:skill` | Builds a skill from the work you and Claude just did. You compare results with and without it and choose. |
| `/watchful:undo` | Lists the fixes you approved. Add an id to remove one. |
| `/watchful:page` | Publishes the last review as a private page. |
| `/watchful:quiet` | Pauses Watchful's notes for this session. Add `today` for the day. |
| `/watchful:off` | Turns Watchful off. Approved fixes remain. |
| `/watchful:on` | Turns it back on. |
| `/watchful:feedback <your words>` | Saves a note for the maintainer. |
| `/watchful:share` | Writes a file of counts and your notes that you can send. It holds no prompts, transcripts or file paths. |

## What it reads and writes

- **Reads:** your Claude session transcripts in `~/.claude/projects`. It never changes them.
- **Writes:** its own folder, `~/.watchful/` (saved reviews, your ratings, handoff notes, a log).
- **Changes a project's `CLAUDE.md` or adds a skill only with your approval.** `/watchful:undo` removes an
  approved rule.
- **Has no server.** Reviews run in your own Claude Code session, under your Claude plan. `/watchful:page`
  publishes a review as a private page on claude.ai, and only when you run it.

## What it costs

Watchful has no charge of its own. Reviews use tokens from your Claude plan, and run only when you ask or after
you choose `/watchful:week always`.

- **Every session:** about 583 tokens (Claude Code's own estimate, from `claude plugin details`).
- **A session review:** about 14,000 tokens (4 reviews counted: 11,600 to 16,900).
- **A week review:** about 51,000 tokens (9 reviews counted: 42,800 to 62,700).
- **A short week review:** about 37,000 tokens. This is an estimate; none has been run and counted yet.
- **Everything else** (the notes Watchful shows you, the weekly numbers, the daily scan) runs without a model.
  A note that asks Claude to act adds a few lines to one reply.

The review figures were measured on 2026-12-07 from one user's saved reviews.

## Remove it

In a terminal:

```
claude plugin uninstall watchful@watchful
claude plugin marketplace remove watchful
```

This disables Watchful. The following remain until you delete them:

- `~/.watchful/`, everything Watchful saved.
- Skills it installed for you, in `~/.claude/skills/` or a project's `.claude/skills/`.
- Rules you approved in a project's `CLAUDE.md`. Run `/watchful:undo` before you uninstall to remove them.
- A cached copy in `~/.claude/plugins/cache/watchful`.

To pause Watchful without removing it, run `/watchful:off`.

## Limits

- Tested on a Mac with Claude Code only. Windows and Codex are not supported.
- It reads Claude's default folder, `~/.claude`. If you moved it with `CLAUDE_CONFIG_DIR`, Watchful sees no sessions.
- A week review run on Sonnet may omit its three closing lines.
- It counts tokens per model. It cannot see your plan's usage limit, so it does not say how close you are.
- Not yet tested by a second user on a fresh install.

## Feedback and license

- Report problems and suggestions at https://github.com/tonyspad/watchful/issues. Issues are public, so review a
  `/watchful:share` file before you attach it.
- Licensed under MIT. See `LICENSE`.
