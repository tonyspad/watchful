---
description: Score how you worked with Claude: this session, or "week" for 7 days. Claude loads it only on a yes to Watchful's review offer or a request for one.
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
