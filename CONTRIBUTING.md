# Contributing

How to build, test and change Watchful. Read `ARCHITECTURE.md` first for the layout, and `docs/code-style.md`
for the style the code is held to.

## Set up

You need Node.js 20 or later and git.

```
git clone https://github.com/tonyspad/watchful
cd watchful
npm ci
npm run check
```

`npm run check` runs the typecheck and then the tests. It should end with every test passing.

## Change something

1. Edit the TypeScript in `src/`. The plugin runs the compiled copy in `plugin/lib/`, never `src/` directly.
2. Run `npm run build:plugin`. It compiles `src/` into `plugin/lib/`, rewrites `plugin/hooks/hooks.json`, and
   saves a hash of the sources. A test fails when `plugin/lib/` is older than `src/`.
3. Run `npm run check`.
4. Commit `src/`, `plugin/lib/` and your tests together.

To check that the compiled copy in the repository matches its source, rebuild and look for changes:

```
npm ci && npm run build:plugin && git status --short
```

No output means they match.

## Try it without touching real data

Run a command from source against a temporary folder:

```
WATCHFUL_HOME="$(mktemp -d)" npm run dev -- scan --days=7
```

Load your working copy as a plugin for one session:

```
claude --plugin-dir ./plugin
```

Check the plugin's files and its always-on cost with Claude Code's own tools:

```
claude plugin validate ./plugin
claude plugin details watchful
```

## Rules for a change

- No runtime dependencies, no network call, no shell. `test/capabilities.test.ts` holds these, and a change
  that needs one must change that test and `SECURITY.md` in the same commit.
- Text that enters Claude's context costs every user tokens. A new note goes in the table in
  `ARCHITECTURE.md` with its measured size.
- A new threshold is a named constant with a comment saying what it controls, and a row in the tunables table.
- Session transcripts are read, never written.
- Copy shown to a user is plain and short, with numbers where a number exists.

## Versions

Bump `version` in `plugin/.claude-plugin/plugin.json`, `package.json` and `package-lock.json` together (a test
checks they agree), add an entry to `CHANGELOG.md`, and tag the commit `v<version>`. An installed copy updates
only when the version changes.
