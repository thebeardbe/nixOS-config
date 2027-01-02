---
description: Have the test-writer add and run tests for a change
argument-hint: "<what to test>"
---
Start agent `test-writer` in the background with `subagent_start` to add and
run tests for the following, then end your turn and read the result from the
completion follow-up message. Never poll `subagent_status` (no waiting tool
exists; do not try to block the turn). The builder must not be involved and
must not see the tests.

Target: $@

Do not fix or change production code yourself. Report the test-writer's
Tests added, Result and Findings verbatim, and do not paste test source into a
builder task.
