---
description: Delegate an implementation task to the builder subagent
argument-hint: "<task>"
---
Start agent `builder` in the background with `subagent_start` to implement this
task, then end your turn and read the result from the completion follow-up
message. Never poll `subagent_status` (no waiting tool exists; do not try to
block the turn). Do not implement it yourself.

Task: $@

Pass any relevant file paths, constraints and the declared `workflow.testCommand`.
The builder may run that test command for feedback and read its output, but it
must not read, create or edit test files or test evidence. Do not paste test
files, test names or test evidence into the builder's task. When it returns, show
its Summary, Files changed and Evidence, then give the user a short manual test
plan.
