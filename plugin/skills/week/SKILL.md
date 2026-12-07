---
description: Review how you worked with Claude over the last 7 days, across every project. Add "short" for a smaller review, "always" to get one every week, or "off" to stop the weekly offer.
argument-hint: "[short | always | off] [your question]"
disable-model-invocation: true
context: fork
agent: watchful:reviewer
background: false
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/bin/watchful review-input *)
---

Review this for the user.

```!
${CLAUDE_PLUGIN_ROOT}/bin/watchful review-input --week --session ${CLAUDE_SESSION_ID} <<'WATCHFUL_ASKED'
$ARGUMENTS
WATCHFUL_ASKED
```
