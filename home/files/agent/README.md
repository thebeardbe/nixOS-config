# pi agent configuration

This directory is the declarative source for everything under `~/.pi/agent/`.

Home-manager deploys it via `home/modules/agent.nix`, which links each file and
configuration directory here into `~/.pi/agent/` as read-only Nix store
symlinks. The same configuration is applied to every host because the module is
imported by the shared `home/home.nix`.

## Making changes

Edit the files in this repository, then apply them with a rebuild. The
`rebuild` alias finds the checkout itself (the directory is `~/nixOS-config` on
some hosts and `~/nixos-config` on others), so run it from anywhere:

```
rebuild
```

On the first activation, home-manager moves any pre-existing real file or
directory under `~/.pi/agent/` to a copy with the `.hm-backup` suffix before
creating the symlink. Those backups are safe to delete once the switch has been
applied.

Do not edit the live copies under `~/.pi/agent/` directly. They are symlinks
into the Nix store, and the next rebuild overwrites any local change.

## Extensions

Local extensions live in `extensions/` and are linked into `~/.pi/agent/extensions/`.

- `deepseek-balance.ts` - shows the DeepSeek API balance in the footer while a
  provider whose name starts with `deepseek` is active, and registers `/balance`
  for an on-demand report from any provider. The footer reads the total balance
  only, e.g. `deepseek ¥110.00`, with multiple currencies joined by `, `
  (`deepseek $4.84, ¥110.00`); when the account is unavailable it says
  `deepseek unavailable` or `deepseek $0.00 (unavailable)`, and errors read
  `deepseek balance: unavailable (<reason>)` or `deepseek: no API key`.
  `/balance` retains the per-currency breakdown, e.g.
  `CNY: total ¥110.00, granted ¥10.00, topped up ¥100.00`.
  `DEEPSEEK_BALANCE=off` (also `0` or `false`) disables it;
  `DEEPSEEK_BALANCE_INTERVAL_MS` overrides the refresh interval (default
  `300000`, minimum `30000`).

  The footer appends a DeepSeek peak/off-peak indicator with a live countdown,
  showing only the current state and when it ends, e.g.
  ` | peak (ends in 01:23)` or ` | off-peak (ends in 49:15)`, so the full line
  looks like `deepseek $4.84 | off-peak (ends in 46:12)`. The countdown uses
  total hours (`HH:MM`, hours may exceed 24) and minutes are rounded up. Peak
  hours are `01:00-04:00` and `06:00-10:00` UTC on Beijing Monday-Friday
  (`09:00-12:00` and `14:00-18:00` Beijing dates), excluding Chinese public
  holidays; all other times are off-peak at half the peak rate. `/balance`
  keeps the current period and multiplier (`peak (2x rates)` or
  `off-peak (0.5x rates, weekend)`), the next change with a countdown and
  absolute UTC/local time with full dates (e.g. `Next change: in 44:00 (Tue
  2027-01-05 01:00 UTC = 2027-01-05 02:00 local)`), schedule and bundled holiday
  years. A local 30s ticker (unref'd,
  cleared on provider switch and shutdown) repaints the footer countdown and
  window boundaries without fetching the balance, which keeps its own refresh
  interval.

  While a DeepSeek model is active in TUI mode, the extension replaces the
  built-in footer with a wrapper around pi's own `FooterComponent` and splices
  the balance into the stats/model line just before the right-aligned
  provider/model block. The auto-compact indicator inside that line uses the
  component default (`(auto)`) because pi does not expose the toggle to
  extensions; other extensions' statuses (for example `subagents`) still render
  on the status line underneath. In non-TUI modes, or if the custom footer
  cannot be installed, the balance falls back to
  `ctx.ui.setStatus("deepseek-balance", ...)`.

  Chinese public holiday ranges (inclusive Beijing dates) are bundled from the
  official State Council notices for 2026 (Jan 1-3, Feb 15-23, Apr 4-6,
  May 1-5, Jun 19-21, Sep 25-27, Oct 1-7) and 2027 (Jan 1-3, Feb 5-13, Apr 3-5,
  May 1-5, Jun 9, Sep 15, Oct 1-7). Add the next year's official dates to
  `BUNDLED_HOLIDAYS` in `extensions/lib/deepseek-balance.ts` before it starts;
  for an unbundled year the indicator and `/balance` note that holidays are not
  bundled and treat them as normal weekdays.

## Agents

Subagents live in `agents/`. Start them in the background with
`subagent_start` (the default); end the turn and read the result from the
completion follow-up message. Never poll `subagent_status` (no waiting tool
exists; do not try to block the turn). The blocking `subagent` tool stays for
chain dispatch or an explicitly blocking call:

- `builder` - production code, build, typecheck, lint. It may run the declared
  test command for feedback and read its output, but never reads or edits test
  files or test evidence.
- `test-writer` - writes tests first, runs them red and reports the red run;
  tests only, separate from the builder. The workflow gate writes test evidence
  under `tests/test-evidence/`, `test/test-evidence/` or root `test-evidence/`.
- `reviewer` - read-only senior review and red-team, restricted by a role
  guard: only read-only inspection shell commands, read-only git subcommands
  and the repo's configured test command are allowed, and writes are limited to
  `.pi/reviews/`.
- `security-reviewer` - on-demand adversarial security review, read-only and
  restricted by a role guard. It has no shell and no write access; only read,
  grep, find and ls are allowed, and every other tool is blocked. Its
  five-heading markdown output is prompt-enforced only, so a parent must treat a
  response that does not match the schema as a failed review, not a pass. It is
  not part of the `/feature` pipeline.
- `comment-reviewer` - read-only comment review with no shell and no write
  access. It applies the comment discipline rules to a supplied report and
  returns delete, compress, keep and borderline findings. Invoked by the
  `/comment-review` prompt.

## Prompts

Local prompt templates live in `prompts/` and are invoked as slash commands:

- `build` (`/build <task>`) - delegate implementation to the builder.
- `test` (`/test <what>`) - have the test-writer write tests first and run them
  red.
- `review` (`/review [scope]`) - dispatch the reviewer on the current change.
- `fix` (`/fix <what>`) - one-line fix made directly by the orchestrator, then
  tests and one commit. It never pushes.
- `comment-review` (`/comment-review [scope]`) - run the comment report for the
  scope or the current change and dispatch `comment-reviewer`. It makes no
  edits.

`/feature` and `/plan` come from the pi-workflow package now, not from a local
template, so they always match the package's current instructions.

## Packages

Pi packages are declared in `settings.json` under `packages` and installed by
pi itself into `~/.pi/agent/npm` (or `git/`) at startup, so they are not
linked by home-manager:

- `npm:pi-web-access` - web search, URL fetching, PDF and video reading
- `npm:@upstash/context7-pi` - library documentation lookup
- `npm:pi-lumo` - our own provider for Proton's official Lumo API
  (`lumo-lite`, `lumo-max`, `apertus-15`), source in `~/Projects/pi-lumo` at
  <https://github.com/thebeardbe/pi-lumo>. It needs a Lumo API key in
  `auth.json`, which `/login` stores per machine.
- `git:http://sellars:8082/git/pi-workflow.git@main` - the `pi-workflow` package,
  served read-only by the sellars git server (design notes in
  `~/Documents/agent-notes/pi/workflow.md`; development happens in the
  pi-workflow checkout on theConstruct). pi installs it into
  `~/.pi/agent/git/sellars/git/pi-workflow`; that installed copy is also what
  `home/files/git-hooks/pre-push` runs (`bin/push-gate.ts`). Loads the
  `comment-guard`, `test-guard`, `workflow-gate` and `orchestrator-guard`
  extensions, the `comment-discipline` and `workflow-discipline` skills, and the
  `comment-report` CLI the `/comment-review` prompt calls. Push a change from the
  checkout to `ssh://sellars-git/srv/git/pi-workflow.git` (`master:main`); pi
  fetches `@main` at startup or on `pi update --extensions`, so no rebuild is
  needed to pick up a new guard.

## Runtime state is intentionally unmanaged

The following paths stay writable on each machine and are deliberately not
copied into this repository or linked by home-manager:

- `sessions/` - per-machine agent session history
- `npm/` - npm runtime cache and prefix
- `git/` - pi runtime git data
- `auth.json` - per-machine credentials
- `models-store.json` - per-machine model state
- `trust.json` - per-machine trust state

Add a file or directory to `home/modules/agent.nix` only when it is
configuration that should be identical across hosts.
