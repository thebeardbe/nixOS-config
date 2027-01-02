---
description: Senior-dev review and red-team of the current change
argument-hint: "[scope]"
---
Start agent `reviewer` in the background with `subagent_start` to review the
current uncommitted change, then end your turn and read the result from the
completion follow-up message. Never poll `subagent_status` (no waiting tool
exists; do not try to block the turn). Give it the git diff summary and the
scope the user named.

Do not fix anything yourself. Report the reviewer's Verdict and Findings by
severity, plus its Not checked section.
