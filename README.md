# Watchful

Watchful is a Claude Code plugin that helps you get better at building with Claude. It is made for vibe coders:
people who build software by directing Claude. It reviews your sessions, names the habits that cost you time and
tokens, and turns work you repeat into reusable skills. It runs inside Claude Code on your machine and has no
server of its own.

## What you get

Watchful's notes appear in your session on their own, at no token cost. The reviews are optional.

1. **Lower token spend.** When a session grows large, Watchful says how much it re-sends on every call and
   recommends a handoff note or a `/compact` instruction.
2. **The right model for the job.** When a session is all chat or document work on a top model, Watchful shows
   the cost so far, the cost on Sonnet, and what to type to switch.
3. **Skills from work you repeat.** When you repeat a routine, Watchful offers to turn it into a skill. You
   compare results with and without it, and keep it only if it wins.
4. **Your week in numbers.** Once a week: sessions, projects, how many sessions passed 200k tokens, and token
   use by project and model.
5. **Better habits with Claude.** An optional review of your session or your week reports what went well, one
   habit to change, and what to fix.
6. **Safer projects.** A week review checks your projects for risks, such as keys committed to git or a
   project with no backup.

## Install

**You need Node.js 20 or later.** Claude Code runs without it, so many machines don't have it. Watchful does nothing
until Node is installed: get the LTS from https://nodejs.org, then start a new session.

1. Check the requirements. Paste this into a terminal:

   ```
   claude --version; node --version; git --version
   g="$(command -v git)"; [ -n "$g" ] && [ -s "$g" ] || echo "git is missing or an empty file ($g): see If the install fails"
   ```
   You need Claude Code 2.1.275 or later (2.1.292 for the terminal command in step 2), Node.js 20 or later, and
   a `git` that prints a version. Without Node.js, Watchful shows one notice a day at session start and does
   nothing else. If git is broken or missing, use [Install without git](#install-without-git).
2. Paste this into a Claude Code session:

   ```
   /plugin install watchful --marketplace tonyspad/watchful
   ```
   Or in your own terminal: `claude plugin install watchful --marketplace tonyspad/watchful`

   Type it yourself. Don't ask Claude to run it for you: Claude's command sandbox blocks writes to
   `~/.claude/plugins`, and the install fails with `EPERM`.
3. Start a new session. The first session opens with a message that begins "Watchful is on".

Watchful installs at the user level, so it is active in every project: the terminal, the desktop app and VS Code.

### Install without git

This route downloads a zip of the plugin over HTTPS and never runs git. In your own terminal:

```
claude plugin marketplace add https://raw.githubusercontent.com/tonyspad/watchful/main/.claude-plugin/nogit/marketplace.json
claude plugin install watchful@watchful
```

Then start a new session, as in step 3. To update later: `claude plugin marketplace update watchful`, then
`claude plugin update watchful@watchful`.

### If the install fails

| What you see | What it means | What to do |
|---|---|---|
| `can't tell whether a git template changes how that address is reached` or `Git stopped before it finished reading init.templateDir` | git is broken or missing. The message names a git setting, but the setting is rarely the cause. | Run `git --version` and `type -a git`. Fix git (next rows), or use [Install without git](#install-without-git). |
| `git clone` prints nothing and makes no folder, or `xcrun: error: unable to exec ... (Exec format error)` | An empty or damaged `git` file sits early in your `PATH`, often `/usr/local/bin/git` left by a failed update. | Run `ls -l "$(command -v git)"`. If its size is 0, move it aside: `sudo mv /usr/local/bin/git /usr/local/bin/git.broken`. On a Mac without developer tools, run `xcode-select --install` first. |
| `EPERM` on a file in `~/.claude/plugins` | The command ran inside Claude's sandbox. | Run the install in your own terminal, or type the `/plugin` command in the session yourself. |
| A certificate or TLS error | Your company inspects HTTPS traffic with its own certificate. | Ask IT for the certificate file and set `NODE_EXTRA_CA_CERTS` to its path before you start `claude`. |
| `Cannot add marketplace "watchful": its source doesn't match` | You added the other catalog before. Both are named `watchful`. | `claude plugin marketplace remove watchful`, then add the one you want. |
| `Watchful needs Node.js 20 or later, and none was found` | Watchful found no `node`. It looks on the `PATH` Claude Code passes to commands, then in `/opt/homebrew/bin` and `/usr/local/bin`. | Run `node --version` in your own terminal. If it prints nothing, install the LTS from https://nodejs.org. If it works there but not in Claude Code, your Node comes from a version manager (nvm, Volta, fnm, asdf) that only sets the `PATH` of interactive shells: install Node from nodejs.org as well. Then start a new session. |
| Nothing above works, or GitHub downloads are blocked | | The last resort: on https://github.com/tonyspad/watchful choose Code, then Download ZIP. Unzip it to a folder you will keep, such as `~/watchful-plugin`. Run `claude plugin marketplace add ~/watchful-plugin`, then `claude plugin install watchful@watchful`. Claude Code reads the plugin from that folder, so moving or deleting it breaks the install, and updating means downloading again. |

### Managed work laptops

- **Run installs in your own terminal.** See the `EPERM` row above.
- **HTTPS inspection.** If your company inspects traffic, git, Node and Claude Code all need its certificate.
  `NODE_EXTRA_CA_CERTS` covers Claude Code and Node; git reads its own settings (`http.sslCAInfo`).
- **Org-managed settings.** Your platform team can install Watchful for everyone, pinned to a commit they
  reviewed, and can allow or block plugin hooks. See [For platform teams](#for-platform-teams).
- **What to send your platform team:** the link to [For platform teams](#for-platform-teams), plus
  `SECURITY.md`.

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

- **Reads:** your Claude session transcripts in `~/.claude/projects` and your prompt history in
  `~/.claude/history.jsonl`. It never changes them. It also reads the names of your installed skills, and in a
  week review it runs read-only `git` commands in the projects you worked in.
- **Writes:** its own folder, `~/.watchful/` (saved reviews, your ratings, handoff notes, counts per session,
  an activity log). Only your account can read it. Session counts and scan reports are deleted after 30 days.
- **Changes your files only with your approval.** On a yes it can add a rule to a `CLAUDE.md`, add "ask first"
  entries to `~/.claude/settings.json`, or turn off unused connectors in a project's
  `.claude/settings.local.json`. `/watchful:undo` removes any of them. Skills are written by Claude, with your
  approval at the time.
- **Moves its own old handoff notes.** A handoff note Claude wrote in a project's `.scratch` folder is moved
  to `~/.watchful/trash/` 7 days after its last change, and deleted 30 days later. Notes you wrote yourself and
  notes tracked in git are left alone.
- **Runs five hooks.** One at session start, one at each prompt, and three in the background after tool calls
  and replies. None can block a tool call or a prompt.
- **Has no server and makes no network call.** Reviews run in your own Claude Code session, under your Claude
  plan. `/watchful:page` publishes a review as a private page on claude.ai, and only when you run it.

`SECURITY.md` lists every read, write and program Watchful can run, and a test holds the code to it.

## What it costs

Watchful has no charge of its own. Reviews use tokens from your Claude plan, and run only when you ask or after
you choose `/watchful:week always`.

- **Every session:** about 440 to 610 tokens. Both are Claude Code's own estimates from
  `claude plugin details watchful` on 2026-12-16: 438 in a clean config folder and 606 on a signed-in machine.
  The estimate varies by setup, so run the command to see yours.
- **A session review:** about 14,000 tokens (4 reviews counted: 11,600 to 16,900).
- **A week review:** about 51,000 tokens (9 reviews counted: 42,800 to 62,700).
- **A short week review:** about 34,000 tokens (an estimate from one run).
- **Everything else** (the notes Watchful shows you, the weekly numbers, the daily scan) runs without a model.
  A note that asks Claude to act adds 60 to 450 tokens to one prompt (`ARCHITECTURE.md` lists each one).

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
- The folder you unzipped, if you used the Download ZIP route.

To pause Watchful without removing it, run `/watchful:off`.

## Limits

- Tested on a Mac with Claude Code only. Linux, Windows, claude.ai, Cowork and Codex are not supported.
- It reads Claude's default folder, `~/.claude`. If you moved it with `CLAUDE_CONFIG_DIR`, set
  `WATCHFUL_CLAUDE_PROJECTS` to the new `projects` folder, or Watchful sees no sessions.
- Changing a threshold means editing a constant and rebuilding (`ARCHITECTURE.md`, "Tunables"). There is no
  configuration file yet.
- A week review run on Sonnet may omit its three closing lines.
- It counts tokens per model. It cannot see your plan's usage limit, so it does not say how close you are.
- Not yet tested by a second user on a fresh install.
- The model note has not yet been scored on other users' sessions. It stays silent in a session that ran a
  shell command, edited code, or was typed in plan mode.

## For platform teams

Everything a reviewer needs is in this repository: the source (`src/`), the tests (`test/`), the compiled copy
that runs (`plugin/lib/`), and three pages written for you.

| Read | For |
|---|---|
| `SECURITY.md` | What Watchful can read, write, run and send, and its known limits. |
| `ARCHITECTURE.md` | The hooks, every note that can enter Claude's context with its size, the code map, and the table of tunables. |
| `CONTRIBUTING.md` | Building, testing and changing it. |

**At a glance.** Each line is detailed in `SECURITY.md`.

- **Network:** none. No network module is imported and nothing calls `fetch`. `test/capabilities.test.ts` fails if
  that changes.
- **Runtime dependencies:** none. `package.json` lists development tools only.
- **Hooks:** five, shipped in `plugin/hooks/hooks.json` and removed with the plugin. None blocks a tool call or a
  prompt. Watchful adds no hooks to any settings file.
- **Writes outside `~/.watchful/`:** only on the user's yes (a `CLAUDE.md` rule, `permissions.ask` entries in
  `~/.claude/settings.json`, one project setting), each reversed by `/watchful:undo`. One exception, told to the
  user: handoff notes Claude wrote in a project's `.scratch/` folder move to `~/.watchful/trash/` after 7 days,
  unless git tracks them.
- **Programs it starts:** read-only `git` commands, and one detached copy of itself for a daily scan.
- **Turn it off:** `/watchful:off` for one user, or uninstall (see [Remove it](#remove-it)).

**Verify what you install.** The compiled copy is built from the source in the same commit:

```
git clone https://github.com/tonyspad/watchful && cd watchful
npm ci
npm run check                               # typecheck and tests
npm run build:plugin && git status --short  # no output: plugin/lib matches src
claude plugin validate ./plugin
```

**Install it for a team, pinned to a commit.** In managed settings (or a project's `.claude/settings.json`),
add the marketplace with the commit you reviewed, and enable the plugin:

```json
{
  "extraKnownMarketplaces": {
    "watchful": {
      "source": { "source": "github", "repo": "tonyspad/watchful", "sha": "<the 40-character commit you reviewed>" }
    }
  },
  "enabledPlugins": { "watchful@watchful": true }
}
```

These keys are from Claude Code's settings documentation (read 2026-12-16). The example has not been run on a
managed account; check it against your Claude Code version before rollout.

- **Updates.** An installed copy changes only when the plugin's version changes, and Claude Code does not
  auto-update third-party marketplaces by default. With a `sha` pin, nothing changes until you move the pin.
- **Hooks.** If your policy sets `allowManagedHooksOnly`, plugin hooks do not run unless you allow them, and
  Watchful's notes will not appear. The review commands still work.
- **Try it first** without installing: `claude --plugin-dir ./plugin` loads a working copy for one session, and
  `WATCHFUL_HOME` points its data at a folder of your choice.
- **Turn it off.** `/watchful:off` stops everything for a user and keeps their approved fixes.

## Feedback and license

- Report problems and suggestions at https://github.com/tonyspad/watchful/issues. Issues are public, so review a
  `/watchful:share` file before you attach it.
- Licensed under MIT. See `LICENSE`.
