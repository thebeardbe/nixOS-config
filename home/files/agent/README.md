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

## Agents

Subagents live in `agents/`. Start them in the background with
`subagent_start` (the default) and read the result from the follow-up message
that arrives on completion; after `subagent_start`, end the turn and do not
call `subagent_wait` or poll `subagent_status`. Use `subagent_wait` only when
deliberately blocking the same turn. The blocking `subagent` tool stays for
chain dispatch or an explicitly blocking call:

- `builder` - production code, build, typecheck, lint.
- `test-writer` - tests only, separate from the builder.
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
- `test` (`/test <what>`) - have the test-writer add and run tests.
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
