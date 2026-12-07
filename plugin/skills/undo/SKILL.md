---
description: Undo a fix you approved in Watchful. With no id, lists the fixes you can undo.
argument-hint: "[id]"
arguments: [id]
disable-model-invocation: true
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/bin/watchful undo *)
---

!`${CLAUDE_PLUGIN_ROOT}/bin/watchful undo $id`

Show the user the lines above exactly as printed, with nothing added.
