---
description: Pause Watchful's in-chat notes (handoff, compact, skill offers) for this session, or for today with "today".
argument-hint: "[today]"
arguments: [scope]
disable-model-invocation: true
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/bin/watchful quiet *)
---

!`${CLAUDE_PLUGIN_ROOT}/bin/watchful quiet $scope --session ${CLAUDE_SESSION_ID}`

Show the user the line above exactly as printed, with nothing added.
