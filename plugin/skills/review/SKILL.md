---
description: Score how you worked with Claude in this session, or add "week" for the last 7 days. The outcome you were after, one habit to try, what to fix, and at most one rule to approve. Claude loads it only when the user says yes to Watchful's week review offer or asks for a Watchful review.
argument-hint: "[week | session id] [your question]"
context: fork
agent: watchful:reviewer
background: false
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/bin/watchful review-input *)
---

Review this for the user.

```!
${CLAUDE_PLUGIN_ROOT}/bin/watchful review-input --session ${CLAUDE_SESSION_ID} <<'WATCHFUL_ASKED'
$ARGUMENTS
WATCHFUL_ASKED
```
