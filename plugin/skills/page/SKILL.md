---
description: Show Watchful's last review as a designed page you can skim, published as a private claude.ai Artifact. Same words as the review, laid out as cards and a labeled list.
argument-hint: "[review id]"
disable-model-invocation: true
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/bin/watchful page *)
---

!`${CLAUDE_PLUGIN_ROOT}/bin/watchful page --session ${CLAUDE_SESSION_ID} $ARGUMENTS`

If the line above says there is no saved review, show it exactly and stop.

Otherwise it names a page file and a description. Read the whole file, then publish it with the Artifact tool:
`file_path` is that file, `description` is the line given, `icon` is "chart" on the first publish. Do not edit the
file or redesign it: Watchful wrote it from the review's own words. The file is named by the review id, so
publishing it again keeps the same link.

Then reply with the link and one line saying it is private until shared. Nothing else.
