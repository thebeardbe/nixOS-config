---
description: Senior-dev review and red-team of the current change
argument-hint: "[scope]"
---
Start agent `reviewer` in the background with `subagent_start` to review the
current uncommitted change. Read its result from the completion (the follow-up
message or `subagent_wait` with the run id). Give it the git diff summary and
the scope the user named.

Do not fix anything yourself. Report the reviewer's Verdict and Findings by
severity, plus its Not checked section.
