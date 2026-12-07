---
description: Tell Watchful what you think of its last review, in your own words. Saves whether you called it right, partly right or wrong, your keep, change or drop on a habit, and on a yes adds the offered rule or fix.
argument-hint: <your words, such as "right, yes add it" or "partly: it missed X">
disable-model-invocation: true
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/bin/watchful mark *)
---

```!
${CLAUDE_PLUGIN_ROOT}/bin/watchful mark --session ${CLAUDE_SESSION_ID}
```

The user's words about the review above:

$ARGUMENTS

Turn those words into marks and save them with the command printed above, changing only the JSON.

- `said`: the user's words exactly as typed.
- `overall`: the user's verdict on the review as a whole: "right", "partly" or "wrong". "Feels right", "the
  scores are right" and "spot on" are right. "Mostly, but it missed X" is partly. Leave it out when the words
  judge nothing about the review (only a yes or no on the rule, say): never guess a verdict.
- `scores`: only when the user names one of the five scores and disagrees with it. One entry each: `scorer` is
  quality, verified, efficiency, clarity or confidence, `mark` is disagree, `level` (met, partly, missed) when
  the user gave one, and `why` in their words. For a week review, add `session`: the short id in brackets on
  that session's entry. Leave `scores` out otherwise: a verdict on the whole review is not a mark on each score.
- `answers`: for a week review, `best`, `worst` and `wanted`, each only when the user's words name the session
  that went best, the one that went worst, or something they wanted and did not get.
- `verdicts`: only when the command lists a habit or rules a keep, change or drop can be saved on, and only for
  the ones the user's words cover. One entry each: `review` is the id on that line, `on` is "habit" or "rule", `answer` is
  keep, change or drop, and `why` is their words. For a habit, add `tried`: true or false, when they said
  whether they tried it. Leave `verdicts` out when the words cover none. Never guess an answer.
- `fixes`: only when the command lists fixes a yes or no can be saved on, and only for the ones the user's
  words name ("yes to fix 1"). One entry each: `n` is the fix's number, `answer` is "yes" or "no". A plain
  "yes" with no fix named is about the rule. Do not edit any file yourself: the command adds the fix so it
  can be undone.
- `derisk`: for a week review, "useful" or "not useful" when the user's words judge its de-risking part (the
  risk lines and the file structure check). Leave it out when they do not.
- `rule`: "yes" when the user said to add the offered rule, "no" when they refused it. Leave it out when they
  said neither. Do not edit the instructions file yourself: the command adds the line so it can be undone.

If there are no words above, show the review and ask the user what they think of it, then stop. If the words
are unclear about the verdict, ask once before saving. After saving, show the lines the command printed, exactly,
with nothing added.
