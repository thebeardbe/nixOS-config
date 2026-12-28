---
description: Apply a single-line fix directly, then run tests and commit
argument-hint: "<what>"
---
The user wants a single-line fix:

$@

You may make this one edit yourself with the `edit` tool. It must be exactly one
line in one file, with old and new text each a single line. Do not combine
multiple edits.

If the change needs more than one line, stop and say so. Offer to run the normal
plan and builder flow instead.

After the edit, run the project's test command. Then commit the single change
with git add and git commit and report what changed. Do not push; pushing still
needs the reviewer's approval.
