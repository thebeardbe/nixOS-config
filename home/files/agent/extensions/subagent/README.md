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
  (`results` is the same `SingleResult[]` as the foreground tool), and one
  follow-up message (`customType: "subagent.background"`, `deliverAs:
  "followUp"`, `triggerTurn: true`) wakes an idle orchestrator. The message
  starts with a header naming the run id, agent(s) and outcome (completed,
  failed, cancelled or completed with N failure(s)), followed by the
  foreground-equivalent summary text.
- `subagent_wait` blocks until a run (or every active one) finishes, returns
  the foreground summary text, and times out without leaving waiters behind.
- `subagent_cancel` aborts the child; the launch path remains the single writer
  of terminal state, so results that already arrived win over a late cancel.
- `session_shutdown` suppresses all later announcements and cancels active
  runs.

`pi-workflow` does not gate `subagent_start` yet. Until it does (see the
contract in `~/Documents/agent-notes/pi/subagents.md`), background starts are
invisible to its stage gate: do not run pipeline stages in background mode
where those guards are live.

## Files

| File | Responsibility |
|---|---|
| `index.ts` | foreground `subagent` tool definition and dispatch |
| `background.ts` | the four background tools and pi glue |
| `background-lifecycle.ts` | terminal state, waiters, announcements, shutdown (no pi import) |
| `background-registry.ts` | pure in-memory run registry, ids, caps, retention, status text |
| `background-helpers.ts` | timeout clamping, summary/details builders, completed-event type |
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
