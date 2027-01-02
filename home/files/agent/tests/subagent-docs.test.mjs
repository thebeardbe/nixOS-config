// Documentation assertions for the background subagent delivery contract,
// the /subagents command and the HC program status docs.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { resolveAgentRoot, resolveRepoRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot([
  "AGENTS.md",
  "README.md",
  path.join("extensions", "subagent", "README.md"),
]);

const read = (relative) => fs.readFileSync(path.join(AGENT_ROOT, relative), "utf8");
const normalize = (text) => text.replace(/\s+/g, " ");

const AGENTS = read("AGENTS.md");
const README = read("README.md");
const SUBAGENT_README = read(path.join("extensions", "subagent", "README.md"));
const REPO_ROOT = resolveRepoRoot();
const DISPATCH_PROMPTS = ["build", "test", "review", "comment-review"];

function delegationSection() {
  const start = AGENTS.indexOf("### Delegation");
  const end = AGENTS.indexOf("### Workflow v2", start);
  assert.ok(start >= 0, "AGENTS.md must have a Delegation section");
  assert.ok(end > start, "Delegation section must end before Workflow v2");
  return normalize(AGENTS.slice(start, end));
}

describe("AGENTS.md delivery wording", () => {
  it("tells the orchestrator to dispatch with subagent_start and end the turn", () => {
    const section = delegationSection();
    assert.match(section, /start subagents in the background with the `subagent_start` tool/i);
    assert.match(section, /after `subagent_start`, end the turn/i);
    assert.match(section, /read the result from the completion follow-up message/i);
  });

  it("forbids polling subagent_status and says no waiting tool exists", () => {
    const section = delegationSection();
    assert.match(section, /never poll `subagent_status`/i);
    assert.match(section, /no waiting tool exists/i);
    assert.doesNotMatch(section, /subagent_wait/i);
  });

  it("no longer offers a waiting tool or an alternative delivery path", () => {
    const section = delegationSection();
    assert.doesNotMatch(section, /`subagent_wait`/i);
    assert.doesNotMatch(section, /deliberately blocking/i);
    assert.doesNotMatch(section, /or `subagent_wait` with the run id/i);
    assert.doesNotMatch(section, /read the result from the completion \(the/i);
  });
});

describe("top-level README delivery wording", () => {
  it("matches the dispatch, end-turn, completion follow-up and no-polling rules", () => {
    const text = normalize(README);
    assert.match(text, /start them in the background with `subagent_start`/i);
    assert.match(text, /end the turn and read the result from the completion follow-up message/i);
    assert.match(text, /never poll `subagent_status`/i);
    assert.match(text, /no waiting tool exists/i);
    assert.match(text, /do not try to block the turn/i);
    assert.doesNotMatch(text, /subagent_wait/i);
  });
});

describe("local prompt delivery wording", () => {
  for (const name of DISPATCH_PROMPTS) {
    it(`${name}.md dispatches with subagent_start and forbids polling`, () => {
      const text = normalize(read(path.join("prompts", `${name}.md`)));
      assert.match(text, /start agent `[^`]+` in the background with `subagent_start`/i);
      assert.match(text, /end your turn and read the result from the completion follow-up message/i);
      assert.match(text, /never poll `subagent_status`/i);
      assert.match(text, /no waiting tool exists/i);
      assert.doesNotMatch(text, /subagent_wait/i);
    });
  }
});

describe("extensions/subagent/README.md", () => {
  it("documents the end-turn, completion follow-up and no-polling contract", () => {
    const text = normalize(SUBAGENT_README);
    assert.match(text, /dispatch with `subagent_start`/i);
    assert.match(text, /end its turn and read the result from the completion follow-up message/i);
    assert.match(text, /never poll `subagent_status`/i);
    assert.match(text, /no waiting tool exists/i);
    assert.match(text, /do not try to block the turn/i);
    assert.doesNotMatch(text, /subagent_wait/i);
  });

  it("documents the /subagents command", () => {
    const text = normalize(SUBAGENT_README);
    assert.match(text, /`\/subagents` command/i);
    assert.match(text, /\/subagents <runId>/);
    assert.match(text, /ctx\.ui\.setStatus\("subagents", text\)/);
  });

  it("documents the HC working program status and its gating", () => {
    const text = normalize(SUBAGENT_README);
    assert.match(text, /HC program status/i);
    assert.match(text, /OSC 7501/);
    assert.match(text, /state=<working\|done\|idle>/);
    assert.match(text, /PI_PROGRAM_STATUS/);
    assert.match(text, /reports `working` with a message naming/i);
    assert.match(text, /interactive TUI mode \(`ctx\.mode === "tui"`\)/i);
    assert.match(text, /`HC_TERMINAL_ID` is set/i);
    assert.match(text, /`PI_PROGRAM_STATUS=1` is set explicitly/i);
    assert.match(text, /Print, JSON and RPC modes never write/i);
    assert.match(text, /On `session_shutdown` the pending timer is cleared/i);
    assert.match(text, /writes one final `done` through the same gate before shutting down/i);
    assert.match(text, /stops all further writes and footer updates/i);
  });

  it("lists the new background modules in its file table", () => {
    for (const file of [
      "background-status.ts",
      "background-command.ts",
      "program-status.ts",
      "background-progress.ts",
      "background-progress-log.ts",
      "background-progress-runtime.ts",
      "background-launch.ts",
      "background-watch.ts",
      "background-herdr.ts",
      "mirror.ts",
    ]) {
      assert.equal(SUBAGENT_README.includes(file), true, `README should mention ${file}`);
    }
  });

  it("documents the instance-scoped progress log path, JSONL shape and 24h cleanup", () => {
    const text = normalize(SUBAGENT_README);
    assert.match(text, /\/tmp\/pi-subagents\/<instanceId>-<runId>\.jsonl/);
    assert.match(text, /`progressLogPath\(instanceId, runId\)`/);
    assert.match(text, /one short instance id \(pid in base36 plus 3 random hex bytes/);
    assert.match(text, /keeps concurrent sessions from sharing or reading each other's logs/);
    assert.match(text, /first line is `{[^}]*"instanceId"[^}]*}`/);
    assert.match(text, /last 400 transcript entries/);
    assert.match(text, /cap at 200 characters/);
    assert.match(text, /first failure warns once and disables that run's log/);
    assert.match(text, /`session_start` removes all `\*\.jsonl` logs older than 24 hours/);
    assert.match(text, /including old `bg-N\.jsonl` files/);
  });

  it("documents footer activity, throttling and /subagents activity lines", () => {
    const text = normalize(SUBAGENT_README);
    assert.match(text, /subagents: 1 running: builder \(bash: sleep 1\)/);
    assert.match(text, /\+N more/);
    assert.match(text, /250ms/);
    assert.match(text, /still-running line with its current activity/i);
    assert.match(text, /\| herdr: t37 \(hc attach t37\)/);
  });

  it("documents /subagents watch selection, overlay options, keys and non-TUI behaviour", () => {
    const text = normalize(SUBAGENT_README);
    assert.match(text, /most recent active run, else the most recent finished run/i);
    assert.match(text, /`ctx\.ui\.custom\(\.\.\., \{ overlay: true \}\)`/);
    assert.match(text, /`tab`, `shift\+tab`, `left` and `right`/);
    assert.match(text, /`q` or `esc` closes the overlay/);
    assert.match(text, /Non-TUI modes \(print, json, rpc\) never call `custom\(\)`/i);
  });

  it("documents SUBAGENTS_HERDR, mirror naming/parent rules, detection and grace", () => {
    const text = normalize(SUBAGENT_README);
    assert.match(text, /`SUBAGENTS_HERDR` controls/);
    assert.match(text, /defaults to `auto`/);
    assert.match(text, /enabled unless the value is `off`, `0` or `false`/i);
    assert.match(text, /hc server status --json/);
    assert.match(text, /cached per session/);
    assert.match(
      text,
      /hc run --bg --json --rm --name sub-<instanceId>-<runId>-<first agent> --cwd/,
    );
    assert.match(text, /mirror\.ts <instanceId> <runId>/);
    assert.match(
      text,
      /truncates the agent first, then the instance, while keeping the run id suffix intact/,
    );
    assert.match(
      text,
      /two different run ids for the same instance and agent never produce the same mirror name/,
    );
    assert.match(text, /no `--no-parent` is passed/);
    assert.match(text, /1-32 characters from `a-z 0-9 - _`/);
    assert.match(text, /capped at 32/);
    assert.match(text, /launch failure .* warns once/i);
    assert.match(text, /OSC 7501 `working` with app `pi-subagent`/);
    assert.match(text, /waits a 2 second grace/);
    assert.match(text, /10 seconds/);
  });

  it("documents mirror instance/run validation and foreign-log refusal", () => {
    const text = normalize(SUBAGENT_README);
    assert.match(text, /validates both `instanceId` and `runId` against `\^\[A-Za-z0-9_-\]\+\$`/);
    assert.match(
      text,
      /names a different run id or a different instance id, the mirror prints a clear message and exits non-zero instead of rendering a foreign log/,
    );
    assert.match(text, /legacy logs without an `instanceId` still parse and are checked by run id only/);
  });

  it("contains no em-dashes in the user-facing docs", () => {
    assert.equal(SUBAGENT_README.includes("\u2014"), false);
    assert.equal(README.includes("\u2014"), false);
  });
});

describe("removed subagent_wait tool", () => {
  it("is not referenced by any non-test file", () => {
    const scanRoot = REPO_ROOT === null ? AGENT_ROOT : REPO_ROOT;
    const needle = Buffer.from("subagent_wait");
    const skippedDirs = new Set([".git", "node_modules", "tests", "__tests__"]);
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!skippedDirs.has(entry.name)) walk(full);
        } else if (entry.isFile()) {
          if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) continue;
          if (fs.readFileSync(full).includes(needle)) offenders.push(full);
        }
      }
    };
    walk(scanRoot);
    assert.deepEqual(offenders, [], `non-test files must not reference subagent_wait: ${offenders.join(", ")}`);
  });
});
