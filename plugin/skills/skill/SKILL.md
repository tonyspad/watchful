---
description: Make a skill out of what you and Claude just did in this session. Add a few words to say which part. Claude builds it, you pick blind between the work with and without it, and it is installed on your yes.
argument-hint: "[which part, in your words]"
disable-model-invocation: true
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/bin/watchful offer *), Bash(${CLAUDE_PLUGIN_ROOT}/bin/watchful pick *)
---

```!
${CLAUDE_PLUGIN_ROOT}/bin/watchful offer ask --session ${CLAUDE_SESSION_ID} <<'WATCHFUL_ASK'
$ARGUMENTS
WATCHFUL_ASK
```

The user wants a skill made from work done in this session. Their words about which part:

$ARGUMENTS

Follow these steps in order.

1. **Name the routine.** From this session, write three lines: what the user asked for in their own words, the
   steps that produced a result they accepted, and each correction they made along the way. With no words above
   and more than one piece of work in the session, ask which one, then stop until they answer. Done when the
   three lines each quote the session.
2. **Check for a skill that already covers it.** Look in this project's `.claude/skills/` and in
   `~/.claude/skills/`. If one does, propose a revision of that skill and go on with it as the target. Done when
   you have said "new skill" or named the skill to revise.
3. **Pick where it lives, and say so.** A task skill belongs to this project's work: `.claude/skills/<name>/` at
   the repo root. A session skill works unchanged in any project: `~/.claude/skills/<name>/`. Pick the task skill
   unless every step would run as written in another project. Done when the user has been told which and why in
   one line.
4. **Build it with the `skill-creator` skill.** Use the user's own phrasings as the triggers, the commands that
   worked here as the procedure, and each correction as a rule. Leave out steps that only this one run needed.
   If the project's CLAUDE.md disagrees with a step, the project wins and the skill says so. Done when the draft
   exists and nothing is installed yet.
5. **Run the blind pick before anything is installed.** Run `${CLAUDE_PLUGIN_ROOT}/bin/watchful pick start <id>`
   with the id the command above printed, and follow what it prints: the user sees your work on the request with
   and without the draft, unlabeled, and picks. Done when that command's last line says kept or not kept.
6. **Kept: show the draft to the user in full and ask: install, change, or drop?** Install only on their yes.
   Not kept: install nothing, and ask whether to change the draft or drop it. Done when they have answered.
7. **Record the answer** with the command printed above: `yes` with `--note "<name> at <path>"` once it is
   installed, `no` if they dropped it. Then show the line that command prints, exactly.
