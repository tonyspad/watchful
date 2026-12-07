---
description: Tell the person who set up Watchful for you what you think. Saved on this machine until you run /watchful:share.
argument-hint: <what you think>
disable-model-invocation: true
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/bin/watchful note *)
---

```!
${CLAUDE_PLUGIN_ROOT}/bin/watchful note <<'WATCHFUL_NOTE'
$ARGUMENTS
WATCHFUL_NOTE
```

Show the user the line above exactly as printed, with nothing added.
