# Watchful

Watchful is a Claude Code plugin that coaches you in the chat while you work. It reads your Claude sessions on
your machine and sends nothing anywhere.

## What it does

- **Reviews how you work with Claude.** Type `/watchful:review week` for your last 7 days, or `/watchful:review`
  for the session you are in.
- **Turns something you keep repeating into a skill.** It offers when it sees one, or type `/watchful:skill` right
  after the work.
- **Keeps sessions from growing costly.** When one gets large, Claude suggests a handoff note or a `/compact`
  line. Nothing to type.
- **Checks your projects for risks,** such as keys saved in git or no backup copy. It is part of every week
  review.

## Install

1. Check what you have. In a terminal, `node --version` should show 20 or later and `claude --version` 2.1.275
   or later. Without Node.js, Watchful says so once a day at session start and does nothing else.
2. Paste this into a Claude Code session:

   ```
   /plugin install watchful --marketplace tonyspad/watchful
   ```
   Or in a terminal: `claude plugin install watchful --marketplace tonyspad/watchful`
3. Start a new session. The first one opens with a message that begins "Watchful is on".

It installs for your user, so it runs in every project: the terminal, the desktop app and VS Code.

## Your first week

1. Work as usual. Watchful stays quiet unless a session gets large or you repeat a routine.
2. After 3 sessions, type `/watchful:review week`: what went well, what could be better, and what to do next.
3. Tell it what you think: `/watchful:mark right`, or `/watchful:mark partly, it missed X`. Your words shape the
   next review.
4. After that, Claude offers the week review itself once 7 days have passed without one.

## Commands

| Type | What it does |
|---|---|
| `/watchful:review` | Reviews this session. Add `week` for the last 7 days. |
| `/watchful:mark <your words>` | Saves what you thought of the last review. A yes adds the rule or fix it offered. |
| `/watchful:skill` | Makes a skill out of what you and Claude just did. You pick between the work with and without it. |
| `/watchful:undo` | Lists the fixes you approved. Add an id to take one out. |
| `/watchful:page` | Shows the last review as a page. |
| `/watchful:quiet` | Pauses Watchful's notes for this session. Add `today` for the day. |
| `/watchful:off` | Turns Watchful off. Fixes you approved stay. |
| `/watchful:on` | Turns it back on. |
| `/watchful:feedback <your words>` | Saves a note for the person who gave you Watchful. |
| `/watchful:share` | Writes a file of counts and your notes for you to send. No prompts, transcripts or file paths. |

## What it reads and writes

- **Reads:** your Claude session transcripts in `~/.claude/projects`. It never changes them.
- **Writes:** its own folder, `~/.watchful/` (saved reviews, your answers, handoff notes, a log).
- **Changes a project's `CLAUDE.md` or adds a skill only when you say yes,** and `/watchful:undo` takes a rule
  back out.
- **Sends nothing off your machine.** `/watchful:page` is the one exception: it publishes a review as a private
  page on claude.ai when you ask for it.

## What it costs

Tokens count against your Claude plan. Watchful itself is free.

- **Every session:** about 583 tokens (Claude Code's own estimate, from `claude plugin details`).
- **A session review:** about 14,000 tokens (4 reviews counted: 11,600 to 16,900).
- **A week review:** about 51,000 tokens (9 reviews counted: 42,800 to 62,700).
- **Everything else** (the handoff and compact notes, the skill offer, the daily scan) runs without a model. A
  note adds a few lines to one reply.

The review numbers were counted on 2026-12-07 from one person's saved reviews.

## Remove it

In a terminal:

```
claude plugin uninstall watchful@watchful
claude plugin marketplace remove watchful
```

That stops Watchful. These stay until you delete them:

- `~/.watchful/`, everything Watchful saved. Delete the folder to remove it.
- Skills it installed for you, in `~/.claude/skills/` or a project's `.claude/skills/`.
- Rules you approved in a project's `CLAUDE.md`. Run `/watchful:undo` before you uninstall to take them out.
- A cached copy in `~/.claude/plugins/cache/watchful`.

To pause it instead of removing it, type `/watchful:off`.

## Limits

- Tested on a Mac with Claude Code only. Windows and Codex are not supported.
- It reads Claude's default folder, `~/.claude`. If you moved it with `CLAUDE_CONFIG_DIR`, Watchful sees no sessions.
- A week review run on Sonnet may leave out its three closing lines.
- Not yet run by a second person from a fresh install.

## Feedback and license

- Problems and ideas: open an issue at https://github.com/tonyspad/watchful/issues. Issues are public, so read a
  `/watchful:share` file before you attach it.
- MIT license. See `LICENSE`.
