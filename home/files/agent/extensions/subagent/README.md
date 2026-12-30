# subagent extension

Delegates work to the agents in `<agent-dir>/agents/`. Two tool families:

## Foreground: `subagent`

Single, parallel or chain dispatch. One child `pi` process per agent, awaited
inside the tool call: the orchestrator cannot take input until it returns.
Parallel mode runs up to 4 tasks at once (`MAX_CONCURRENCY`), at most 8 per
call (`MAX_PARALLEL_TASKS`).

Its parameter names, output text and `details` shape
(`{mode, agentScope, projectAgentsDir, results}`) are a contract: the
`pi-workflow` package gates and records stages from them. Do not change them.

## Background: `subagent_start` / `subagent_status` / `subagent_wait` / `subagent_cancel`

- `subagent_start` (`agent`+`task`, or `tasks`, no chain) returns immediately
  with a run id (`bg-1`, `bg-2`, ...) and `details.results` empty. The child
  runs with its own `AbortController`, never the tool call's signal. At most 8
  background runs may be active at once; a 9th is refused with the reason.
- When a run finishes, exactly one `subagent:completed` event is emitted on
  `pi.events` with `{runId, mode, agentScope, projectAgentsDir, results}`
  (`results` is the same `SingleResult[]` as the foreground tool). A follow-up
  message (`customType: "subagent.background"`, `deliverAs: "followUp"`,
  `triggerTurn: true`) wakes an idle orchestrator unless a `subagent_wait`
  waiter is attached to that run, in which case the waiter receives the same
  summary as its tool result and the duplicate follow-up is skipped. The
  message starts with a header naming the run id, agent(s) and outcome
  (completed, failed, cancelled or completed with N failure(s)), followed by
  the foreground-equivalent summary text.
- `subagent_wait` deliberately blocks the same turn until a run (or every
  active one) finishes, returns the foreground summary text, and times out
  without leaving waiters behind. A waiter disposed on timeout removes itself,
  so a later completion still sends the follow-up. Waiters are tracked per run,
  so parallel waits do not suppress each other's delivery. After a normal
  `subagent_start` it duplicates the automatic delivery and should not be used.
- `subagent_status` is a single on-demand check, not a polling tool.
- `subagent_cancel` aborts the child; the launch path remains the single writer
  of terminal state, so results that already arrived win over a late cancel.
- `session_shutdown` suppresses all later announcements and cancels active
  runs.

`pi-workflow` does not gate `subagent_start` yet. Until it does (see the
contract in `~/Documents/agent-notes/pi/subagents.md`), background starts are
invisible to its stage gate: do not run pipeline stages in background mode
where those guards are live.

## Delivery semantics

`subagent_start` returns as soon as the run is registered. On completion the
extension emits `subagent:completed` (the workflow gate listens to it) and,
when no `subagent_wait` waiter is attached to that run, sends the follow-up
message headed with the run id, agent(s) and outcome. The model should end its
turn after `subagent_start` and let that message wake it: it must not call
`subagent_wait` or poll `subagent_status`. `subagent_wait` exists only for
deliberately blocking the same turn, for example scripted sequencing, and
duplicates the delivery after a normal start.

## Footer status and `/subagents`

On background start and finish the extension sets
`ctx.ui.setStatus("subagents", text)` on the latest tool context, guarded when
that context has no usable `ui`. Examples: `subagents: 2 running (bg-21
builder, bg-22 reviewer)`, `subagents: 1 done, 1 running`, or `subagents: 1
done`. When there are no active or finished runs to show, it clears the status
with `undefined`. Finished runs stay counted until the registry evicts them.

The `/subagents` command prints the run list using the registry formatter (one
line per run with run id, mode, state, agents, elapsed and failed count for
finished runs) plus a short summary line. `/subagents <runId>` prints that
run's summary text, the same text `subagent_wait` returns, or an unknown-id
message listing the known ids. It prints through `ctx.ui.notify`; the
`subagent_status` tool remains the model-facing check.

## HC program status

herdr-core derives terminal status only from the program's OSC 7501 reports.
`program-status.ts` formats the same sequence pi uses:
`\x1b]7501;state=<working|done|idle>:app=pi[:msg=<base64 message>]\x1b\\`.
Messages replace runs of control characters with one space, then trim and cap
at 2048 UTF-8 bytes, matching pi's formatter.

Writes fail closed. They happen only when the latest extension context is in
interactive TUI mode (`ctx.mode === "tui"`), stdout is a TTY, and terminal
support is known: either `PI_PROGRAM_STATUS=1` is set explicitly, or
`HC_TERMINAL_ID` is set (running inside herdr-core, whose terminal supports
OSC 7501). Print, JSON and RPC modes never write, and `PI_PROGRAM_STATUS=0` is a
hard off switch even inside herdr-core. Without an explicit opt-in or
`HC_TERMINAL_ID`, a TUI terminal that has not confirmed OSC 7501 support stays
silent, matching pi's own reporter.

The extension tracks pi's own run (`agent_start` sets active, `agent_settled`
clears it). After `agent_settled` it schedules an update on a deferred 0ms tick
so its report lands after pi's own `done`/`idle` report from the same event. If
any background run is still active it reports `working` with a message naming
them, for example `2 background subagents: bg-21 builder, bg-22 reviewer`. When
the last background run finishes and pi is not in a run, it reports `done`. If
pi is in a run it does not override pi's report. On `session_shutdown` the
pending timer is cleared; if the controller had overridden the program status
with `working`, it writes one final `done` through the same gate before
shutting down, then stops all further writes and footer updates.

## Files

| File | Responsibility |
|---|---|
| `index.ts` | foreground `subagent` tool definition and dispatch |
| `background.ts` | the four background tools, pi event glue and command wiring |
| `background-lifecycle.ts` | terminal state, waiters, announcements, shutdown (no pi import) |
| `background-registry.ts` | pure in-memory run registry, ids, caps, retention, status text |
| `background-helpers.ts` | timeout clamping, summary/details builders, status text, completed-event type |
| `background-status.ts` | footer status and deferred OSC 7501 status controller |
| `background-command.ts` | human-facing `/subagents` command |
| `program-status.ts` | OSC 7501 formatting and gated stdout writer |
| `limits.ts`, `shared.ts`, `results.ts`, `summary.ts` | pieces shared by both families |
| `run.ts` | spawning one child `pi` process in JSON mode |
| `params.ts` | tool schemas |
| `agents.ts`, `prompt.ts`, `workflow-profile.ts` | agent discovery, prompt append, model profile |
| `render.ts`, `render-format.ts` | foreground presentation |

`PI_SUBAGENT_EXTENSIONS` (absolute extension paths, path-delimiter separated) is
forwarded to each child as `--extension`, and `PI_AGENT_ROLE=<agent>` is set on
it, which is how the role guards reach a child. Both paths keep this behaviour.

Tests: `tests/background-subagent.test.mjs` and
`tests/background-lifecycle.test.mjs`, run with `node --test tests/*.test.mjs`
from `home/files/agent`.
