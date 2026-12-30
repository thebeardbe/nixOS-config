// Documentation assertions for the background subagent delivery contract,
// the /subagents command and the HC program status docs.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { resolveAgentRoot } from "./agent-root.mjs";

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

function delegationSection() {
  const start = AGENTS.indexOf("### Delegation");
  const end = AGENTS.indexOf("### Workflow v2", start);
  assert.ok(start >= 0, "AGENTS.md must have a Delegation section");
  assert.ok(end > start, "Delegation section must end before Workflow v2");
  return normalize(AGENTS.slice(start, end));
}

describe("AGENTS.md delivery wording", () => {
  it("points to the follow-up message and says to end the turn", () => {
    const section = delegationSection();
    assert.match(section, /follow-up message that arrives on completion/i);
    assert.match(section, /after `subagent_start`, end the turn/i);
  });

  it("forbids waiting or polling after a background start", () => {
    const section = delegationSection();
    assert.match(section, /do not call `subagent_wait` or poll `subagent_status`/i);
    assert.match(section, /use `subagent_wait` only when deliberately blocking/i);
  });

  it("no longer offers subagent_wait as an equal default delivery path", () => {
    const section = delegationSection();
    assert.doesNotMatch(
      section,
      /follow-up message headed with the run id, agent and outcome, or `subagent_wait`/i,
    );
    assert.doesNotMatch(section, /or `subagent_wait` with the run id/i);
    assert.doesNotMatch(section, /read the result from the completion \(the/i);
  });
});

describe("top-level README delivery wording", () => {
  it("matches the follow-up, end-turn and no-polling rules", () => {
    const text = normalize(README);
    assert.match(text, /read the result from the follow-up message that arrives on completion/i);
    assert.match(text, /after `subagent_start`, end the turn/i);
    assert.match(text, /do not call `subagent_wait` or poll `subagent_status`/i);
    assert.match(text, /use `subagent_wait` only when deliberately blocking/i);
    assert.doesNotMatch(text, /or `subagent_wait` with the run id/i);
  });
});

describe("extensions/subagent/README.md", () => {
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

  it("documents the progress log path, JSONL shape and 24h cleanup", () => {
    const text = normalize(SUBAGENT_README);
    assert.match(text, /\/tmp\/pi-subagents\/<runId>\.jsonl/);
    assert.match(text, /`progressLogPath\(runId\)`/);
    assert.match(text, /last 400 transcript entries/);
    assert.match(text, /cap at 200 characters/);
    assert.match(text, /first failure warns once and disables that run's log/);
    assert.match(text, /older than 24 hours/);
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
    assert.match(text, /hc run --bg --json --rm --name sub-<runId>-<first agent> --cwd/);
    assert.match(text, /no `--no-parent` is passed/);
    assert.match(text, /1-32 characters from `a-z 0-9 - _`/);
    assert.match(text, /capped at 32/);
    assert.match(text, /launch failure .* warns once/i);
    assert.match(text, /OSC 7501 `working` with app `pi-subagent`/);
    assert.match(text, /waits a 2 second grace/);
    assert.match(text, /10 seconds/);
  });

  it("contains no em-dashes in the user-facing docs", () => {
    assert.equal(SUBAGENT_README.includes("\u2014"), false);
    assert.equal(README.includes("\u2014"), false);
  });
});
