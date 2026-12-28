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

Subagents live in `agents/` and are dispatched with the `subagent` tool:

- `builder` - production code, build, typecheck, lint.
- `test-writer` - tests only, separate from the builder.
- `reviewer` - read-only senior review and red-team.
- `security-reviewer` - on-demand adversarial security review, read-only and
  restricted by a role guard. It has no shell and no write access; only read,
  grep, find and ls are allowed, and every other tool is blocked. Its
  five-heading markdown output is prompt-enforced only, so a parent must treat a
  response that does not match the schema as a failed review, not a pass. It is
  not part of the `/feature` pipeline.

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

## Runtime state is intentionally unmanaged

The following paths stay writable on each machine and are deliberately not
copied into this repository or linked by home-manager:

- `sessions/` — per-machine agent session history
- `npm/` — npm runtime cache and prefix
- `git/` — pi runtime git data
- `auth.json` — per-machine credentials
- `models-store.json` — per-machine model state
- `trust.json` — per-machine trust state

Add a file or directory to `home/modules/agent.nix` only when it is
configuration that should be identical across hosts.
