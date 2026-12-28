---
description: Have the test-writer add and run tests for a change
argument-hint: "<what to test>"
---
Start agent `test-writer` in the background with `subagent_start` to add and
run tests for the following. Read its result from the completion (the follow-up
message or `subagent_wait` with the run id). The builder must not be involved
and must not see the tests.

Target: $@

Do not fix or change production code yourself. Report the test-writer's
Tests added, Result and Findings verbatim, and do not paste test source into a
builder task.
