---
description: Review comments for bloat using the comment report and comment-reviewer agent
argument-hint: "[scope]"
---
Scope: $@

Run the comment report from the project directory with the bash tool:

`node --experimental-strip-types /home/thebeardbe/.pi/agent/git/sellars/git/pi-workflow/bin/comment-report.ts`

If Scope is set, pass the scope paths as arguments to the command. If Scope is
empty, run it with no path arguments so the report covers the current change. A
block violation exits 1; still pass the report output.

Then start agent `comment-reviewer` in the background with `subagent_start` to
review the comments in scope, then end your turn and read the result from the
completion follow-up message. Never poll `subagent_status` (no waiting tool
exists; do not try to block the turn). Pass the scope and the full report
output.

Do not edit code or comments yourself. Report the reviewer's Verdict, Findings
and Borderline list.
