# Changelog

One entry per published version. An installed copy updates only when the version in
`plugin/.claude-plugin/plugin.json` changes.

## 0.3.4 (2026-12-18)

Changed
- The README's install section opens with the Node.js 20 requirement, and the troubleshooting table explains
  the "needs Node.js" message.

## 0.3.3 (2026-12-18)

Fixed
- The troubleshooting row for adding both catalogs quotes the message Claude Code really prints.

## 0.3.2 (2026-12-18)

Easier install on a work laptop.

Added
- An install that needs no git: a catalog fetched over HTTPS that installs a zip of the plugin, attached to each
  GitHub release (README, "Install without git").
- A requirements check to paste before installing. It names git, and the 2.1.292 minimum for the terminal
  command.
- "If the install fails": the misleading `init.templateDir` error, an empty `git` file early in `PATH`, `EPERM`
  inside Claude's sandbox, certificate errors, and a Download ZIP route as the last resort.
- "Managed work laptops", and a one-glance list for platform teams of what Watchful reads, writes, runs and sends.

## 0.3.1 (2026-12-16)

Changed
- The model note judges the whole session. It shows once, at any prompt from the sixth on, when every request
  so far was chat or document work on a top model and a switch to Sonnet would pay back within 5 more
  requests. Before, it looked only at the first 5 requests and counted them by size.
- A request typed in plan mode never counts as chat.
- Three showings in a row with no switch pause the note for 10 days. Before, they ended it for good.
- The README lists what Watchful gives you as one numbered section.

## 0.3.0 (2026-12-16)

Hardening before the first outside review, and the source in the open.

Security
- A handoff note in a project's `.scratch` folder is resumed from, or moved, only when Watchful saw Claude
  write it. Before, any file named like a handoff note counted, including one that arrived with a cloned repo.
- A change parked for another project reaches Claude as a quoted, one-line note to pass on to the user. Before,
  it arrived as "a change the user approved" with the text unquoted.
- A rule a review proposes can be written only to a `CLAUDE.md` in `~/.claude`, the folder the review ran in,
  or a git repo below the home folder.
- Files under `~/.watchful` are mode 0600 and folders 0700. Before, they were 0644 and 0755. The first daily
  scan after the update narrows what earlier versions wrote.
- Saved session state holds counts and hashes, never the text of a command.
- Secret-shaped text is replaced before a command or a quote is written to the activity log, kept in the fix
  cache, or handed to the reviewer.
- The review page loads no web fonts. It was the only request to another site in the product.

Changed
- The audit log is a plain activity log. Its hash chain forked whenever two hooks wrote at once, so the chain
  and `watchful audit verify` are removed.
- The daily scan deletes session state and scan reports older than 30 days.
- The daily scan's peak memory fell from 1.39 GB to 0.62 GB on 30 days of one user's sessions (2 runs each).
- The `/watchful:review` description shown in the command menu is 148 characters, down from 283.

Fixed
- A command named with characters such as `g++` no longer stops a fix from being built.

Repository
- The public repository now holds the TypeScript source, the tests and the build scripts, with
  `ARCHITECTURE.md`, `SECURITY.md`, `CONTRIBUTING.md` and this file. Before, it held compiled code only.
- `test/capabilities.test.ts` pins what the code can do: no network, no `eval`, `git` as the only other program.
- The test runner moved from vitest 2 to 4, which cleared 7 `npm audit` findings in development tools. There
  are still no runtime dependencies.

## 0.2.0 (2026-12-16)

- Watchful offers to turn off the claude.ai connectors a project loads and rarely calls.
- Watchful says once when a session's first 5 requests were small jobs on a top model.
- From this version on, every publish has its own version number.

## 0.1.0 (2026-12-07)

First public version: the handoff and compact notes, skill offers, the weekly numbers, session and week
reviews, `/watchful:mark`, `/watchful:undo`, `/watchful:page`, and the kill switch. It was published six times
under this one number between 2026-12-07 and 2026-12-15.
