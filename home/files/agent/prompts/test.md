---
description: Have the test-writer write tests first and run them red for a change
argument-hint: "<what to test>"
---
Start agent `test-writer` in the background with `subagent_start` to write the
tests first for the following and run them red (expected failure), then end your
turn and read the result from the completion follow-up message. Never poll
`subagent_status` (no waiting tool exists; do not try to block the turn). The
builder must not be involved and must not see the tests. The workflow gate
writes the red evidence, not the test-writer.

Target: $@

Do not fix or change production code yourself. Report the test-writer's
Tests added, Result and Findings verbatim, and do not paste test source or test
evidence into a builder task.
