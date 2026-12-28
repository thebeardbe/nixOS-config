---
description: Delegate an implementation task to the builder subagent
argument-hint: "<task>"
---
Start agent `builder` in the background with `subagent_start` to implement this
task. Read its result from the completion (the follow-up message or
`subagent_wait` with the run id). Do not implement it yourself.

Task: $@

Pass any relevant file paths and constraints. When it returns, show its
Summary, Files changed and Evidence, then give the user a short manual test
plan. Do not paste test files or test names into the builder's task.
