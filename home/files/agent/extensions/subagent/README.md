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

## Background: `subagent_start` / `subagent_status` / `subagent_cancel`

- `subagent_start` (`agent`+`task`, or `tasks`, no chain) returns immediately
  with a run id (`bg-1`, `bg-2`, ...) and `details.results` empty. The child
  runs with its own `AbortController`, never the tool call's signal. At most 8
  background runs may be active at once; a 9th is refused with the reason.
- When a run finishes, exactly one `subagent:completed` event is emitted on
  `pi.events` with `{runId, mode, agentScope, projectAgentsDir, results}`
  (`results` is the same `SingleResult[]` as the foreground tool). A follow-up
  message (`customType: "subagent.background"`, `deliverAs: "followUp"`,
  `triggerTurn: true`) is always sent and wakes an idle orchestrator. Calling
  `subagent_status` never suppresses or replaces it. The message starts with a
  header naming the run id, agent(s) and outcome (completed, failed, cancelled
  or completed with N failure(s)), followed by the foreground-equivalent
  summary text.
- `subagent_status` is a single on-demand status check, not a polling loop;
  results arrive automatically as follow-up messages. It never suppresses or
  replaces follow-up delivery.
- `subagent_cancel` aborts the child; the launch path remains the single writer
  of terminal state, so results that already arrived win over a late cancel.
- `session_shutdown` suppresses all later announcements and cancels active
  runs.

`pi-workflow` gates and records stages from `subagent_start` as well as the
foreground tool (see the contract in `~/Documents/agent-notes/pi/subagents.md`).

## Delivery semantics

`subagent_start` returns as soon as the run is registered. On completion the
extension emits `subagent:completed` (the workflow gate listens to it) and
always sends the follow-up message headed with the run id, agent(s) and
outcome. Nothing suppresses that delivery. The model should dispatch with
`subagent_start`, end its turn and read the result from the completion follow-up
message. Never poll `subagent_status` (no waiting tool exists; do not try to
block the turn).

## Live progress, log and footer

`background-progress.ts` is a pure tracker (no pi, fs or process imports). It
keeps the last 400 transcript entries derived from the child's JSON stream:
tool starts (`bash: sleep 1`, `read: src/a.ts`), tool ends (`bash ok 1.2s:
first output line`), assistant text snippets (first line, one per assistant
`message_end`) and started/finished state entries. Entries strip control characters
(replacing runs with one space), collapse whitespace and cap at 200 characters; every
rendered line is sanitised again before reaching a terminal. The tracker exposes `entries`, `currentActivity`
(the running tool summary, or `writing response` between tools), `start`,
`append`, `finish` and `trim`. `renderProgressLines` turns a header plus entries
into width-aware screen lines with optional height and scroll offset; the
in-pi overlay and the herdr mirror share it.

At extension load each pi process creates one short instance id (pid in base36
plus 3 random hex bytes from `node:crypto`), shared by the progress runtime and
the herdr controller. Both factories require the caller to pass that shared
`instanceId` and throw a clear Error naming the option when it is omitted. Each
background run writes
`/tmp/pi-subagents/<instanceId>-<runId>.jsonl` (mode default), and
`progressLogPath(instanceId, runId)` in `background-progress-log.ts` is the
single path helper; it rejects either id unless it matches `^[A-Za-z0-9_-]+$`.
Run ids still restart at `bg-1` per session, but the
instance id keeps concurrent sessions from sharing or reading each other's
logs, so their mirrors and finished lines no longer collide. The first line is
`{"runId","instanceId","mode","agents","cwd","startedAt"}` whose
`instanceId` matches the one in `/tmp/pi-subagents/<instanceId>-<runId>.jsonl`,
each
progress event adds `{"timestamp"}` to the normalized event, and the final
line is `{"state","finishedAt"}`. Normalized events are `tool_start`
(`{type,tool,summary}`), `tool_end` (`{type,tool,ok,durationMs?,text}`) and
`assistant_text` (`{type,text}`). Writes are serialized and best effort: the
first failure warns once and disables that run's log without failing the run.
The log is bounded: once it grows past 800 lines it is rewritten atomically
(temp file then rename in the same directory) to the start line plus the most
recent 400 lines, preserving order and keeping the final line. The mirror reads
it incrementally from the last byte offset, buffers a partial trailing line,
and restarts parsing cleanly when the file is replaced (new inode) or shrinks.
`session_start` removes all `*.jsonl` logs older than 24 hours, including old
`bg-N.jsonl` files, ignoring cleanup errors.

On background start and finish the extension sets
`ctx.ui.setStatus("subagents", text)` on the latest tool context, guarded when
that context has no usable `ui`. Active runs include current tool activity:
`subagents: 1 running: builder (bash: sleep 1)`. Parallel runs name up to two
active agents plus `+N more`; finished runs stay counted, for example
`subagents: 1 done, 1 running: builder (bash: sleep 1)` or `subagents: 1 done`.
When there are no active or finished runs, it clears the status with
`undefined`. Activity updates are throttled to at most one footer repaint per
250ms; start and finish repaint immediately. Finished runs stay counted until
the registry evicts them.

The `/subagents` command prints the run list using the registry formatter (one
line per run with run id, mode, state, agents, elapsed and failed count for
finished runs) plus a short summary line. Running rows append the current
activity, for example `bg-3 | single | running | agent: builder | elapsed: 24s
| bash: sleep 1`. `/subagents <runId>` prints that run's summary text, or for a
running run the still-running line with its current activity; unknown ids print
the known-ids message plus a short usage hint naming the accepted forms:
`/subagents`, `/subagents <runId>`, `/subagents watch|view|show [runId]` and
`/subagents <runId> watch|view|show`. The slash-command menu description reads
`List background subagent runs; <runId> shows status; watch|view|show [runId]
or <runId> watch|view|show opens the live viewer`. Argument autocomplete
(`getArgumentCompletions`) suggests the action words `watch`, `view` and `show`
with short descriptions, plus known run ids with their state and agent names,
when the argument is empty or matches an action or run id prefix. After an
action word plus a space it completes run ids as full arguments (`watch bg-1`,
`view bg-1`, `show bg-1`); after a known run id plus a space it completes the
action words as full arguments (`bg-1 watch`, `bg-1 view`, `bg-1 show`). Unknown
ids and non-matching prefixes return no suggestions. It prints
through `ctx.ui.notify`; the `subagent_status` tool remains the model-facing
check and uses the same activity-aware formatter.

## `/subagents watch [runId]`

`watch`, `view` and `show` are equivalent aliases. Accepted forms are
`/subagents watch [runId]`, `/subagents view [runId]`,
`/subagents show [runId]` and the run id first:
`/subagents <runId> watch|view|show`. Extra tokens or an unknown action word
fall through to the unknown run id warning and its usage hint.

`/subagents watch` (or `view`/`show`) with no run id picks the most recent
active run, else the most recent finished run. `/subagents watch <runId>` (or
`view`/`show`, or `<runId> watch|view|show`) picks that run, and an unknown id
prints the known-ids message. In TUI mode it opens a modal overlay through
`ctx.ui.custom(..., { overlay: true })` rendering the shared progress helper:
header with run id, agents, state, elapsed time and current tool, then the live
transcript tail. Repaints are event-driven through a progress runtime listener,
no polling. Keys: `tab`, `shift+tab`, `left` and `right` cycle active runs then
recent finished runs (evict order); `up`/`down` and `pageUp`/`pageDown` scroll
back through the transcript; `q` or `esc` closes the overlay. Non-TUI modes
(print, json, rpc) never call `custom()` and print the rendered transcript lines
through the command output instead.

## Herdr mirror (`hc`)

`SUBAGENTS_HERDR` controls the read-only herdr mirror. It defaults to `auto`:
enabled unless the value is `off`, `0` or `false` (case-insensitive), so `auto`,
`1`, `true` or unset all enable it. In auto mode the extension checks for `hc`
on `PATH` and runs `hc server status --json`
with a short timeout; only exit 0 with a JSON object whose `core` is an object
with a non-empty string `id`, a positive numeric `pid` (either top-level `pid`,
as in the real `{"core":{"id","name"},"pid":...,...}` shape, or `core.pid`),
and, when present on `core` or at top level, a `state` of `live` or `running`
counts as running. Anything else, including `{"core":{}}` or a stopped state,
falls back silently to the pi viewer. A positive result is cached
per session and re-checked only after a failure. When `hc` is missing or the core is stopped the extension is silent:
no mirror, no warning, and the pi viewer keeps working.

For each background run, once, `background-herdr.ts` launches a mirror terminal:

```
hc run --bg --json --rm --name sub-<instanceId>-<runId>-<first agent> --cwd <cwd> \
  node --experimental-strip-types <extension>/mirror.ts <instanceId> <runId>
```

The inherited environment keeps `HC_TERMINAL_ID`, and no `--no-parent` is
passed, so the mirror is a child of this session's terminal and appears under
the session in herdr-app. `--rm` removes it when it exits. Names follow hc's
rule of 1-32 characters from `a-z 0-9 - _`; the instance id, run id and first
agent name are sanitised and the total is capped at 32. When the cap bites the
builder truncates the agent first, then the instance, while keeping the run id
suffix intact (falling back to `sub-<runId>` if no instance characters fit), so
two different run ids for the same instance and agent never produce the same
mirror name. A launch failure (hc error, non-JSON output or
timeout) warns once through the normal warning path and never blocks or fails
the subagent run. If hc dies mid-run, only the mirror fails; the pi viewer and
the run continue. The captured hc output is `{"address":"t39","agent":...,
"parent":"t1","state":"live",...}`; the `address` is stored on the run.

`mirror.ts` polls `/tmp/pi-subagents/<instanceId>-<runId>.jsonl` every 300ms
(no `fs.watch`) and parses the start line, events and finished line
incrementally through the shared tracker, so it renders the same transcript as
the pi overlay. It validates both `instanceId` and `runId` against
`^[A-Za-z0-9_-]+$` before building the log path through the shared helper and
exits non-zero with a usage error otherwise. If the log's start line names a
different run id or a different instance id, the mirror prints a clear message
and exits non-zero instead of rendering a foreign log; legacy logs without an
`instanceId` still parse and are checked by run id only. The header shows
run id, mode, agent(s), state, elapsed time and current activity; below it is
the transcript tail sized to `process.stdout.columns` and `rows` (defaults
80x24). It clears the screen and homes the cursor on change or once a second
for the elapsed timer. At start it emits OSC 7501 `working` with app
`pi-subagent` and a message such as `bg-3 builder`; when the finished line
appears it renders the final frame, emits OSC 7501 `done`, waits a 2 second
grace so an attached viewer sees the end, then exits 0. If the log has not
appeared within about 10 seconds it prints a clear waiting/failed message and
exits non-zero. `SIGINT` and `SIGTERM` exit cleanly and emit `done`.

Two fail-safe timeouts exit an orphaned mirror if the parent pi dies mid-run: a
maximum overall lifetime of 2 hours (`SUBAGENTS_MIRROR_MAX_MS` overrides, in
milliseconds) and a stall timeout when the log has not grown for 60 minutes
(`SUBAGENTS_MIRROR_STALL_MS` overrides). On either it renders a clear final
line, emits OSC 7501 `done`, and exits non-zero.

The mirror address appears as a suffix in `/subagents` listing rows and in
`/subagents <runId>` output: `| herdr: t37 (hc attach t37)`. `/subagents watch`
inside pi stays available when hc is running, so both viewers can be used at
the same time.

## HC program status

herdr-core derives terminal status only from the program's OSC 7501 reports.
`program-status.ts` formats the shared sequence for app `pi` and the mirror's
app `pi-subagent`:
`\x1b]7501;state=<working|done|idle>:app=<pi|pi-subagent>[:msg=<base64 message>]\x1b\\`.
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
| `background.ts` | the three background tools, pi event glue and command wiring |
| `background-launch.ts` | starts one background run and forwards child progress events |
| `background-herdr.ts` | hc detection, mirror launch args/name builder and launch controller |
| `mirror.ts` | read-only herdr progress terminal (incremental reader use, frame renderer, OSC status, timeouts) |
| `background-lifecycle.ts` | terminal state, announcements, shutdown (no pi import) |
| `background-registry.ts` | pure in-memory run registry, ids, caps, retention, status text |
| `background-progress.ts` | pure progress tracker, formatting and width-aware render helper |
| `background-progress-log.ts` | `/tmp/pi-subagents` log path, bounded JSONL writer, parser/incremental reader and 24h cleanup |
| `background-progress-runtime.ts` | per-run tracker, log writer and live listeners |
| `background-helpers.ts` | summary and details builders, status text, completed-event type |
| `background-status.ts` | footer status and deferred OSC 7501 status controller |
| `background-command.ts` | human-facing `/subagents` command and `watch` routing |
| `background-watch.ts` | in-pi watch overlay and non-TUI transcript output |
| `program-status.ts` | shared OSC 7501 formatting and gated stdout writer |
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
