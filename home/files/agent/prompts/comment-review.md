---
description: Review comments for bloat using the comment report and comment-reviewer agent
argument-hint: "[scope]"
---
Scope: $@

Run the comment report from the project directory with the bash tool:

`node --experimental-strip-types /mnt/black-glass/Git-projects/pi-workflow/bin/comment-report.ts`

If Scope is set, pass the scope paths as arguments to the command. If Scope is
empty, run it with no path arguments so the report covers the current change. A
block violation exits 1; still pass the report output.

Then use the `subagent` tool (single mode, agent `comment-reviewer`) to review
the comments in scope. Pass the scope and the full report output.

Do not edit code or comments yourself. Report the reviewer's Verdict, Findings
and Borderline list.
