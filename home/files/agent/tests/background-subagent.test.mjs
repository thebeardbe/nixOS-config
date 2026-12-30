// Tests for the pure background-subagent modules:
//   extensions/subagent/background-registry.ts
//   extensions/subagent/background-helpers.ts
//   extensions/subagent/limits.ts
//   extensions/subagent/summary.ts
//   extensions/subagent/results.ts
//
// background.ts is wiring only and pulls in the pi runtime, so it is not
// imported here; nothing in this file spawns a child process or touches the
// network or the wall clock (every timestamp is passed in).
//
// Run with:  node --test tests/background-subagent.test.mjs

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(path.join("extensions", "subagent", "background-registry.ts"));

const load = (relative) => import(pathToFileURL(path.join(AGENT_ROOT, relative)).href);

const {
  BackgroundRunRegistry,
  MAX_FINISHED_RUNS,
  deriveRunState,
  countFailedResults,
  formatRunStatus,
  formatHerdrMirrorHint,
} = await load(path.join("extensions", "subagent", "background-registry.ts"));

const {
  DEFAULT_WAIT_TIMEOUT_MS,
  MIN_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  emptyRunDetails,
  clampTimeout,
  makeFailedResult,
  summarizeRun,
  formatBackgroundFollowUpHeader,
  runDetails,
  detailsForIds,
  backgroundToolResult,
  knownIdsText,
  formatRunIdentifier,
  formatActiveRunsMessage,
  formatSubagentsFooterStatus,
} = await load(path.join("extensions", "subagent", "background-helpers.ts"));

const { MAX_PARALLEL_TASKS, MAX_CONCURRENCY, MAX_ACTIVE_BACKGROUND_RUNS } = await load(
  path.join("extensions", "subagent", "limits.ts"),
);

const { buildSingleSummary, buildParallelSummary } = await load(
  path.join("extensions", "subagent", "summary.ts"),
);

const {
  getFinalOutput,
  isFailedResult,
  getResultOutput,
  truncateParallelOutput,
} = await load(path.join("extensions", "subagent", "results.ts"));

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  contextTokens: 0,
  turns: 0,
};

function assistantMessage(text) {
  return { role: "assistant", content: [{ type: "text", text }] };
}

function makeResult(overrides = {}) {
  return {
    agent: "scout",
    agentSource: "user",
    task: "look around",
    exitCode: 0,
    messages: [assistantMessage("done")],
    stderr: "",
    usage: { ...ZERO_USAGE },
    ...overrides,
  };
}

function makeFailed(overrides = {}) {
  return makeResult({
    exitCode: 1,
    messages: [],
    stderr: "boom",
    errorMessage: "boom",
    ...overrides,
  });
}

function startInput(overrides = {}) {
  return {
    mode: "single",
    agentScope: "user",
    projectAgentsDir: null,
    agents: ["scout"],
    startedAt: 1_000,
    ...overrides,
  };
}

function startedRun(registry, overrides = {}) {
  const outcome = registry.start(startInput(overrides));
  assert.equal(outcome.ok, true, "expected run to start");
  return outcome.run;
}

describe("limits", () => {
  it("exposes the shared caps", () => {
    assert.equal(MAX_PARALLEL_TASKS, 8);
    assert.equal(MAX_CONCURRENCY, 4);
    assert.equal(MAX_ACTIVE_BACKGROUND_RUNS, 8);
  });

  it("keeps the registry's finished-run cap at 20", () => {
    assert.equal(MAX_FINISHED_RUNS, 20);
  });
});

describe("results helpers", () => {
  it("getFinalOutput returns the last assistant text", () => {
    const messages = [
      assistantMessage("first"),
      { role: "user", content: [{ type: "text", text: "ignore me" }] },
      assistantMessage("last"),
    ];
    assert.equal(getFinalOutput(messages), "last");
  });

  it("getFinalOutput skips an assistant message with no text part", () => {
    const messages = [
      assistantMessage("earlier"),
      { role: "assistant", content: [{ type: "tool_use", id: "1", name: "x", input: {} }] },
    ];
    assert.equal(getFinalOutput(messages), "earlier");
  });

  it("getFinalOutput returns empty string for no messages", () => {
    assert.equal(getFinalOutput([]), "");
  });

  it("isFailedResult classifies exit codes and stop reasons", () => {
    assert.equal(isFailedResult(makeResult()), false);
    assert.equal(isFailedResult(makeResult({ exitCode: 1 })), true);
    assert.equal(isFailedResult(makeResult({ stopReason: "error" })), true);
    assert.equal(isFailedResult(makeResult({ stopReason: "aborted" })), true);
    assert.equal(isFailedResult(makeResult({ stopReason: "end" })), false);
  });

  it("getResultOutput prefers errorMessage, then stderr, then assistant text", () => {
    assert.equal(
      getResultOutput(makeFailed({ errorMessage: "err", stderr: "out", messages: [assistantMessage("msg")] })),
      "err",
    );
    assert.equal(
      getResultOutput(makeFailed({ errorMessage: undefined, stderr: "out", messages: [assistantMessage("msg")] })),
      "out",
    );
    assert.equal(
      getResultOutput(makeFailed({ errorMessage: undefined, stderr: "", messages: [assistantMessage("msg")] })),
      "msg",
    );
    assert.equal(getResultOutput(makeFailed({ errorMessage: undefined, stderr: "" })), "(no output)");
  });

  it("getResultOutput ignores stderr on success and falls back to (no output)", () => {
    assert.equal(getResultOutput(makeResult({ stderr: "noise" })), "done");
    assert.equal(getResultOutput(makeResult({ messages: [], stderr: "noise" })), "(no output)");
  });

  it("truncateParallelOutput leaves output at the exact cap untouched", () => {
    const exact = "a".repeat(50 * 1024);
    assert.equal(truncateParallelOutput(exact), exact);
  });

  it("truncateParallelOutput truncates one byte over the cap and reports the omitted count", () => {
    const over = "a".repeat(50 * 1024 + 1);
    const out = truncateParallelOutput(over);
    assert.notEqual(out, over);
    assert.match(out, /^a+\n\n\[Output truncated: \d+ bytes omitted\. Full output preserved in tool details\.\]$/);
    const omitted = Number(out.match(/truncated: (\d+) bytes omitted/)[1]);
    assert.equal(omitted, 1);
    assert.equal(out.startsWith("a".repeat(50 * 1024)), true);
  });

  it("truncateParallelOutput accounts for byte length, not character count, on unicode", () => {
    const emoji = "\u{1F600}"; // 4 UTF-8 bytes
    const big = emoji.repeat(20_000); // 80,000 bytes, 20,000 code points
    const out = truncateParallelOutput(big);
    const body = out.split("\n\n[Output truncated:")[0];
    assert.ok(Buffer.byteLength(body, "utf8") <= 50 * 1024);
    assert.ok(Buffer.byteLength(body, "utf8") > 50 * 1024 - 4);
    const omitted = Number(out.match(/truncated: (\d+) bytes omitted/)[1]);
    assert.equal(omitted, Buffer.byteLength(big, "utf8") - Buffer.byteLength(body, "utf8"));
  });
});

describe("summary builders", () => {
  it("buildSingleSummary returns the final output on success", () => {
    assert.deepEqual(buildSingleSummary(makeResult()), { text: "done", isError: false });
  });

  it("buildSingleSummary falls back to (no output)", () => {
    assert.deepEqual(buildSingleSummary(makeResult({ messages: [] })), {
      text: "(no output)",
      isError: false,
    });
  });

  it("buildSingleSummary labels failures with the stop reason or 'failed'", () => {
    assert.deepEqual(buildSingleSummary(makeFailed({ stopReason: "error" })), {
      text: "Agent error: boom",
      isError: true,
    });
    assert.deepEqual(buildSingleSummary(makeFailed({ stopReason: "aborted", errorMessage: "cancelled" })), {
      text: "Agent aborted: cancelled",
      isError: true,
    });
    assert.deepEqual(buildSingleSummary(makeFailed({ errorMessage: undefined, stderr: "stderr-only" })), {
      text: "Agent failed: stderr-only",
      isError: true,
    });
    assert.deepEqual(buildSingleSummary(makeFailed({ errorMessage: undefined, stderr: "" })), {
      text: "Agent failed: (no output)",
      isError: true,
    });
  });

  it("buildParallelSummary counts successes and labels each block", () => {
    const results = [
      makeResult({ agent: "alpha", messages: [assistantMessage("ok")] }),
      makeFailed({ agent: "beta", stopReason: "error", errorMessage: "kaput" }),
    ];
    const text = buildParallelSummary(results);
    assert.match(text, /^Parallel: 1\/2 succeeded\n\n/);
    assert.match(text, /### \[alpha\] completed\n\nok/);
    assert.match(text, /### \[beta\] failed \(error\)\n\nkaput/);
    assert.match(text, /\n\n---\n\n/);
  });

  it("buildParallelSummary omits a failure reason of 'end' and handles all-failed", () => {
    const text = buildParallelSummary([
      makeFailed({ agent: "a", stopReason: "end", errorMessage: "e1" }),
      makeFailed({ agent: "b", errorMessage: "e2" }),
    ]);
    assert.match(text, /^Parallel: 0\/2 succeeded/);
    assert.match(text, /### \[a\] failed\n\n/);
    assert.match(text, /### \[b\] failed\n\n/);
  });

  it("buildParallelSummary handles an empty result list", () => {
    assert.equal(buildParallelSummary([]), "Parallel: 0/0 succeeded\n\n");
  });
});

describe("registry: start", () => {
  it("assigns deterministic ids bg-1, bg-2, ...", () => {
    const registry = new BackgroundRunRegistry();
    const ids = [1, 2, 3].map(() => startedRun(registry).id);
    assert.deepEqual(ids, ["bg-1", "bg-2", "bg-3"]);
  });

  it("retains the start input on the run and copies the agents array", () => {
    const registry = new BackgroundRunRegistry();
    const agents = ["alpha", "beta"];
    const run = startedRun(registry, {
      mode: "parallel",
      agentScope: "both",
      projectAgentsDir: "/tmp/agents",
      agents,
      startedAt: 4_200,
    });
    agents.push("mutated");
    assert.equal(run.mode, "parallel");
    assert.equal(run.agentScope, "both");
    assert.equal(run.projectAgentsDir, "/tmp/agents");
    assert.deepEqual(run.agents, ["alpha", "beta"]);
    assert.equal(run.state, "running");
    assert.equal(run.startedAt, 4_200);
    assert.deepEqual(run.results, []);
    assert.equal(run.finishedAt, undefined);
    assert.equal(registry.get(run.id), run);
  });

  it("allows exactly 8 active runs and refuses the 9th with a reason", () => {
    const registry = new BackgroundRunRegistry();
    for (let i = 1; i <= 8; i++) {
      const outcome = registry.start(startInput({ startedAt: i }));
      assert.equal(outcome.ok, true, `run ${i} should start`);
      assert.equal(outcome.run.id, `bg-${i}`);
    }
    assert.equal(registry.activeRuns().length, 8);

    const refused = registry.start(startInput({ startedAt: 9 }));
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /8 active background runs/);
    assert.match(refused.reason, /limit 8/);
    assert.equal(registry.activeRuns().length, 8);
    assert.equal(registry.get("bg-9"), undefined);
  });

  it("a refused start does not consume an id", () => {
    const registry = new BackgroundRunRegistry(1, 20);
    const first = startedRun(registry).id;
    const refused = registry.start(startInput());
    assert.equal(refused.ok, false);
    assert.equal(registry.get("bg-2"), undefined);

    registry.complete(first, [makeResult()], 2_000);
    const next = startedRun(registry);
    assert.equal(next.id, "bg-2");
    assert.equal(registry.start(startInput()).ok, false, "slot is filled again by bg-2");

    registry.complete(next.id, [makeResult()], 3_000);
    assert.equal(startedRun(registry).id, "bg-3", "capacity follows maxActive after reuse");
  });

  it("frees a slot when an active run completes or is cancelled", () => {
    const registry = new BackgroundRunRegistry(1, 20);
    const first = startedRun(registry);
    assert.equal(registry.start(startInput()).ok, false);

    registry.complete(first.id, [makeResult()], 2_000);
    const second = startedRun(registry);
    assert.equal(second.id, "bg-2");
    assert.equal(registry.start(startInput()).ok, false);

    registry.cancel(second.id, 3_000);
    const third = startedRun(registry);
    assert.equal(third.id, "bg-3");
  });

  it("honours a custom maxActive", () => {
    const registry = new BackgroundRunRegistry(2, 5);
    assert.equal(startedRun(registry).id, "bg-1");
    assert.equal(startedRun(registry).id, "bg-2");
    const refused = registry.start(startInput());
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /limit 2/);
  });
});

describe("registry: complete and state derivation", () => {
  it("deriveRunState is completed for empty and all-success results, failed otherwise", () => {
    assert.equal(deriveRunState([]), "completed");
    assert.equal(deriveRunState([makeResult(), makeResult()]), "completed");
    assert.equal(deriveRunState([makeResult(), makeFailed()]), "failed");
    assert.equal(deriveRunState([makeFailed({ stopReason: "aborted" })]), "failed");
  });

  it("countFailedResults counts failed entries only", () => {
    assert.equal(countFailedResults([]), 0);
    assert.equal(countFailedResults([makeResult(), makeFailed(), makeFailed()]), 2);
  });

  it("marks a run completed when no result failed", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    const results = [makeResult(), makeResult({ agent: "other" })];
    const done = registry.complete(run.id, results, 5_000);
    assert.equal(done.state, "completed");
    assert.equal(done.finishedAt, 5_000);
    assert.deepEqual(done.results, results);
    assert.equal(registry.activeRuns().length, 0);
  });

  it("marks a run completed when it finishes with no results", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    const done = registry.complete(run.id, [], 5_000);
    assert.equal(done.state, "completed");
    assert.deepEqual(done.results, []);
  });

  it("marks a run failed when any result failed (mixed results)", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    const results = [makeResult(), makeFailed({ agent: "bad" })];
    const done = registry.complete(run.id, results, 5_000);
    assert.equal(done.state, "failed");
    assert.equal(countFailedResults(done.results), 1);
  });

  it("marks a run failed when all results failed", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    const done = registry.complete(run.id, [makeFailed(), makeFailed()], 5_000);
    assert.equal(done.state, "failed");
    assert.equal(countFailedResults(done.results), 2);
  });

  it("returns undefined for an unknown run id", () => {
    const registry = new BackgroundRunRegistry();
    assert.equal(registry.complete("bg-404", [makeResult()], 5_000), undefined);
  });

  it("ignores a second complete on an already finished run", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    const results = [makeResult()];
    registry.complete(run.id, results, 5_000);
    assert.equal(registry.complete(run.id, [makeFailed()], 9_000), undefined);
    const stored = registry.get(run.id);
    assert.equal(stored.state, "completed");
    assert.equal(stored.finishedAt, 5_000);
    assert.deepEqual(stored.results, results);
  });

  it("cannot complete a cancelled run", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    registry.cancel(run.id, 5_000);
    assert.equal(registry.complete(run.id, [makeResult()], 6_000), undefined);
    assert.equal(registry.get(run.id).state, "cancelled");
    assert.equal(registry.get(run.id).finishedAt, 5_000);
  });
});

describe("registry: cancel", () => {
  it("cancels a running run and records the finish time", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    const outcome = registry.cancel(run.id, 7_000);
    assert.equal(outcome.status, "cancelled");
    assert.equal(outcome.run.state, "cancelled");
    assert.equal(outcome.run.finishedAt, 7_000);
    assert.equal(registry.activeRuns().length, 0);
  });

  it("a run cannot be cancelled twice", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    const first = registry.cancel(run.id, 7_000);
    assert.equal(first.status, "cancelled");

    const second = registry.cancel(run.id, 8_000);
    assert.equal(second.status, "finished");
    assert.equal(second.run.state, "cancelled");
    assert.equal(registry.get(run.id).finishedAt, 7_000, "finish time must not change on the second cancel");
  });

  it("reports finished for a completed run without changing it", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    registry.complete(run.id, [makeResult()], 5_000);
    const outcome = registry.cancel(run.id, 8_000);
    assert.equal(outcome.status, "finished");
    assert.equal(outcome.run.state, "completed");
    assert.equal(registry.get(run.id).finishedAt, 5_000);
  });

  it("reports unknown for a run that never existed", () => {
    const registry = new BackgroundRunRegistry();
    assert.deepEqual(registry.cancel("bg-1", 1_000), { status: "unknown" });
  });
});

describe("registry: listing, ordering and retention", () => {
  it("splits active and finished runs", () => {
    const registry = new BackgroundRunRegistry();
    const a = startedRun(registry, { startedAt: 100 });
    const b = startedRun(registry, { startedAt: 200 });
    registry.complete(a.id, [makeResult()], 300);
    assert.deepEqual(registry.activeRuns().map((r) => r.id), [b.id]);
    assert.deepEqual(registry.finishedRuns().map((r) => r.id), [a.id]);
  });

  it("orders active runs newest started first with id tie-break", () => {
    const registry = new BackgroundRunRegistry();
    const a = startedRun(registry, { startedAt: 500 });
    const b = startedRun(registry, { startedAt: 500 });
    const c = startedRun(registry, { startedAt: 100 });
    assert.deepEqual(registry.activeRuns().map((r) => r.id), [b.id, a.id, c.id]);
  });

  it("orders finished runs newest finished first with id tie-break", () => {
    const registry = new BackgroundRunRegistry();
    const a = startedRun(registry, { startedAt: 100 });
    const b = startedRun(registry, { startedAt: 200 });
    const c = startedRun(registry, { startedAt: 300 });
    registry.complete(a.id, [makeResult()], 900);
    registry.complete(b.id, [makeResult()], 1_000);
    registry.complete(c.id, [makeResult()], 1_000);
    assert.deepEqual(registry.finishedRuns().map((r) => r.id), [c.id, b.id, a.id]);
  });

  it("list() returns running runs first, then finished newest first", () => {
    const registry = new BackgroundRunRegistry();
    const a = startedRun(registry, { startedAt: 100 });
    const b = startedRun(registry, { startedAt: 200 });
    const c = startedRun(registry, { startedAt: 300 });
    registry.complete(a.id, [makeResult()], 400);
    registry.cancel(b.id, 500);
    assert.deepEqual(registry.list().map((r) => r.id), [c.id, b.id, a.id]);
    assert.deepEqual(registry.knownIds(), [c.id, b.id, a.id]);
  });

  it("retains the 20 most recent finished runs, evicting the oldest completion", () => {
    const registry = new BackgroundRunRegistry(1, 20);
    const finishedIds = [];
    for (let i = 1; i <= 20; i++) {
      const run = startedRun(registry, { startedAt: i * 100 });
      registry.complete(run.id, [makeResult()], i * 100 + 50);
      finishedIds.push(run.id);
    }
    assert.equal(registry.finishedRuns().length, 20);
    assert.equal(registry.get("bg-1") !== undefined, true, "bg-1 is still retained at exactly 20");

    const next = startedRun(registry, { startedAt: 3_000 });
    registry.complete(next.id, [makeResult()], 3_050);
    assert.equal(registry.finishedRuns().length, 20);
    assert.equal(registry.get("bg-1"), undefined, "oldest finished run must be evicted");
    assert.equal(registry.get(next.id) !== undefined, true);
    assert.equal(registry.knownIds().includes("bg-1"), false);
    assert.deepEqual(
      registry.finishedRuns().map((r) => r.id).slice(0, 3),
      [next.id, "bg-20", "bg-19"],
    );
  });

  it("eviction follows completion order, not finish timestamps", () => {
    const registry = new BackgroundRunRegistry(2, 2);
    const a = startedRun(registry, { startedAt: 100 });
    const b = startedRun(registry, { startedAt: 200 });
    registry.complete(a.id, [makeResult()], 900); // completed first, later timestamp
    registry.complete(b.id, [makeResult()], 300);

    const c = startedRun(registry, { startedAt: 400 });
    registry.complete(c.id, [makeResult()], 500);
    assert.equal(registry.get(a.id), undefined, "first-finished run is the one evicted");
    assert.equal(registry.get(b.id) !== undefined, true);
    assert.equal(registry.get(c.id) !== undefined, true);
  });

  it("a cancelled run counts toward retention and can be evicted", () => {
    const registry = new BackgroundRunRegistry(3, 2);
    const a = startedRun(registry);
    registry.cancel(a.id, 500);
    const b = startedRun(registry);
    registry.complete(b.id, [makeResult()], 600);
    assert.equal(registry.finishedRuns().length, 2);

    const c = startedRun(registry);
    registry.complete(c.id, [makeResult()], 700);
    assert.equal(registry.get(a.id), undefined);
    assert.equal(registry.finishedRuns().length, 2);
  });
});

describe("formatRunStatus and formatStatus", () => {
  it("formats a running single run from passed-in timestamps", () => {
    const run = { ...startedRun(new BackgroundRunRegistry(), { startedAt: 1_000 }) };
    assert.equal(formatRunStatus(run, 6_500), "bg-1 | single | running | agent: scout | elapsed: 5s");
  });

  it("uses 'agents' and joins names for parallel runs", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, {
      mode: "parallel",
      agents: ["alpha", "beta"],
      startedAt: 10_000,
    });
    assert.equal(formatRunStatus(run, 10_999), "bg-1 | parallel | running | agents: alpha, beta | elapsed: 0s");
  });

  it("uses finishedAt instead of now for finished runs and appends the failed count", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { startedAt: 1_000 });
    registry.complete(run.id, [makeResult(), makeFailed()], 13_500);
    const stored = registry.get(run.id);
    const atEarlyNow = formatRunStatus(stored, 99_000);
    const atLateNow = formatRunStatus(stored, 1_000_000);
    assert.equal(atEarlyNow, "bg-1 | single | failed | agent: scout | elapsed: 12s | failed: 1");
    assert.equal(atLateNow, atEarlyNow, "elapsed of a finished run must not depend on now");
  });

  it("reports failed: 0 for a completed run", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { startedAt: 0 });
    registry.complete(run.id, [makeResult()], 2_000);
    assert.equal(
      formatRunStatus(registry.get(run.id), 50_000),
      "bg-1 | single | completed | agent: scout | elapsed: 2s | failed: 0",
    );
  });

  it("reports failed count for a cancelled run too", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { startedAt: 0 });
    registry.cancel(run.id, 1_000);
    assert.equal(
      formatRunStatus(registry.get(run.id), 50_000),
      "bg-1 | single | cancelled | agent: scout | elapsed: 1s | failed: 0",
    );
  });

  it("clamps elapsed at 0 when now precedes startedAt and floors fractions", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { startedAt: 10_000 });
    assert.match(formatRunStatus(run, 9_000), /\| elapsed: 0s$/);
    assert.match(formatRunStatus(run, 11_999), /\| elapsed: 1s$/);
  });

  it("formats one line per run in list order", () => {
    const registry = new BackgroundRunRegistry();
    const a = startedRun(registry, { startedAt: 1_000 });
    const b = startedRun(registry, { startedAt: 2_000, mode: "parallel", agents: ["x", "y"] });
    registry.complete(a.id, [makeResult()], 4_000);
    const text = registry.formatStatus(5_000);
    assert.equal(
      text,
      [
        "bg-2 | parallel | running | agents: x, y | elapsed: 3s",
        "bg-1 | single | completed | agent: scout | elapsed: 3s | failed: 0",
      ].join("\n"),
    );
    assert.equal(registry.formatStatusFor(b.id, 5_000), text.split("\n")[0]);
  });

  it("formatStatus says so when there are no runs", () => {
    const registry = new BackgroundRunRegistry();
    assert.equal(registry.formatStatus(1_000), "No background runs.");
  });

  it("formatStatusFor returns undefined for an unknown id", () => {
    const registry = new BackgroundRunRegistry();
    assert.equal(registry.formatStatusFor("bg-99", 1_000), undefined);
  });

  it("formatRunStatus appends activity only for running runs", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { startedAt: 1_000 });
    assert.equal(
      formatRunStatus(run, 3_000, "bash: sleep 1"),
      "bg-1 | single | running | agent: scout | elapsed: 2s | bash: sleep 1",
    );
    registry.complete(run.id, [makeResult()], 5_000);
    assert.equal(
      formatRunStatus(registry.get(run.id), 9_000, "bash: ignored"),
      "bg-1 | single | completed | agent: scout | elapsed: 4s | failed: 0",
    );
  });

  it("formatStatus and formatStatusFor pass activity per run id", () => {
    const registry = new BackgroundRunRegistry();
    const a = startedRun(registry, { startedAt: 1_000, agents: ["alpha"] });
    const b = startedRun(registry, { startedAt: 2_000, agents: ["beta"] });
    const activities = new Map([
      [a.id, "bash: a"],
      [b.id, "read: b.ts"],
    ]);
    const text = registry.formatStatus(1_500, (id) => activities.get(id));
    assert.equal(
      text,
      [
        "bg-2 | single | running | agent: beta | elapsed: 0s | read: b.ts",
        "bg-1 | single | running | agent: alpha | elapsed: 0s | bash: a",
      ].join("\n"),
    );
    assert.equal(
      registry.formatStatusFor(a.id, 1_500, (id) => activities.get(id)),
      "bg-1 | single | running | agent: alpha | elapsed: 0s | bash: a",
    );
  });

  it("formatHerdrMirrorHint returns undefined without an address and formats one with it", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    assert.equal(formatHerdrMirrorHint(run), undefined);
    assert.equal(registry.setHerdrAddress("bg-unknown", "t1"), false);
    assert.equal(registry.setHerdrAddress(run.id, ""), false);
    assert.equal(registry.setHerdrAddress(run.id, "t37"), true);
    assert.equal(formatHerdrMirrorHint(run), "herdr: t37 (hc attach t37)");
  });

  it("formatRunStatus includes the herdr mirror hint for running and finished runs", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { startedAt: 1_000 });
    registry.setHerdrAddress(run.id, "t37");
    assert.equal(
      formatRunStatus(run, 3_000, "bash: sleep 1"),
      "bg-1 | single | running | agent: scout | elapsed: 2s | bash: sleep 1 | herdr: t37 (hc attach t37)",
    );
    registry.complete(run.id, [makeResult()], 5_000);
    assert.equal(
      formatRunStatus(registry.get(run.id), 9_000),
      "bg-1 | single | completed | agent: scout | elapsed: 4s | failed: 0 | herdr: t37 (hc attach t37)",
    );
  });
});

describe("background helpers", () => {
  it("clampTimeout falls back to the 300000 ms default when unset or not finite", () => {
    assert.equal(DEFAULT_WAIT_TIMEOUT_MS, 300_000);
    assert.equal(MIN_WAIT_TIMEOUT_MS, 1_000);
    assert.equal(MAX_WAIT_TIMEOUT_MS, 600_000);
    assert.equal(clampTimeout(undefined), 300_000);
    assert.equal(clampTimeout(Number.NaN), 300_000);
    assert.equal(clampTimeout(Number.POSITIVE_INFINITY), 300_000);
    assert.equal(clampTimeout(Number.NEGATIVE_INFINITY), 300_000);
  });

  it("clampTimeout clamps to the 1000..600000 ms boundaries", () => {
    assert.equal(clampTimeout(0), 1_000);
    assert.equal(clampTimeout(-5_000), 1_000);
    assert.equal(clampTimeout(999), 1_000);
    assert.equal(clampTimeout(1_000), 1_000);
    assert.equal(clampTimeout(1_001), 1_001);
    assert.equal(clampTimeout(300_000), 300_000);
    assert.equal(clampTimeout(599_999), 599_999);
    assert.equal(clampTimeout(600_000), 600_000);
    assert.equal(clampTimeout(600_001), 600_000);
    assert.equal(clampTimeout(10_000_000), 600_000);
  });

  it("clampTimeout floors fractional values before clamping", () => {
    assert.equal(clampTimeout(1_500.9), 1_500);
    assert.equal(clampTimeout(999.9), 1_000);
    assert.equal(clampTimeout(599_999.9), 599_999);
  });

  it("emptyRunDetails returns the foreground-compatible empty details shape", () => {
    assert.deepEqual(emptyRunDetails(), {
      mode: "single",
      agentScope: "user",
      projectAgentsDir: null,
      results: [],
      runId: undefined,
    });
    assert.deepEqual(emptyRunDetails("bg-3"), {
      mode: "single",
      agentScope: "user",
      projectAgentsDir: null,
      results: [],
      runId: "bg-3",
    });
  });

  it("makeFailedResult builds a failing SingleResult carrying the message", () => {
    const result = makeFailedResult("scout", "do the thing", "process died");
    assert.equal(result.agent, "scout");
    assert.equal(result.agentSource, "unknown");
    assert.equal(result.task, "do the thing");
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.messages, []);
    assert.equal(result.stderr, "process died");
    assert.equal(result.errorMessage, "process died");
    assert.deepEqual(result.usage, ZERO_USAGE);
    assert.equal(isFailedResult(result), true);
  });

  it("summarizeRun reports a cancelled empty run", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    registry.cancel(run.id, 2_000);
    assert.equal(summarizeRun(registry.get(run.id)), "Cancelled bg-1");
  });

  it("summarizeRun carries no follow-up header prefix", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    registry.complete(run.id, [makeResult({ messages: [assistantMessage("plain body")] })], 2_000);
    const text = summarizeRun(registry.get(run.id));
    assert.equal(text, "plain body");
    assert.equal(text.includes("Background subagent"), false);
    assert.equal(text.includes("bg-1"), false);
  });

  it("summarizeRun falls back to (no output) for a single run with no results", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    registry.complete(run.id, [], 2_000);
    assert.equal(summarizeRun(registry.get(run.id)), "(no output)");
  });

  it("summarizeRun uses the single summary for single runs", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    registry.complete(run.id, [makeResult({ messages: [assistantMessage("hello")] })], 2_000);
    assert.equal(summarizeRun(registry.get(run.id)), "hello");
  });

  it("summarizeRun uses the parallel summary for parallel runs", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { mode: "parallel", agents: ["a", "b"] });
    registry.complete(
      run.id,
      [makeResult({ agent: "a" }), makeFailed({ agent: "b", errorMessage: "nope" })],
      2_000,
    );
    const text = summarizeRun(registry.get(run.id));
    assert.match(text, /^Parallel: 1\/2 succeeded/);
    assert.match(text, /### \[b\] failed\n\nnope/);
  });

  it("runDetails mirrors the run including runId", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { agentScope: "both", projectAgentsDir: "/tmp/p" });
    registry.complete(run.id, [makeResult()], 2_000);
    const details = runDetails(registry.get(run.id));
    assert.deepEqual(details, {
      mode: "single",
      agentScope: "both",
      projectAgentsDir: "/tmp/p",
      results: registry.get(run.id).results,
      runId: "bg-1",
    });
  });

  it("detailsForIds returns run details for a single known id", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    registry.complete(run.id, [makeResult()], 2_000);
    const details = detailsForIds(registry, [run.id, "bg-unknown"]);
    assert.equal(details.runId, "bg-1");
    assert.equal(details.mode, "single");
    assert.equal(details.results.length, 1);
  });

  it("detailsForIds merges multiple runs into parallel details", () => {
    const registry = new BackgroundRunRegistry();
    const a = startedRun(registry, { startedAt: 1, agentScope: "both", projectAgentsDir: "/tmp/p" });
    const b = startedRun(registry, { startedAt: 2, agentScope: "user", agents: ["beta"] });
    registry.complete(a.id, [makeResult({ agent: "alpha" })], 10);
    registry.complete(b.id, [makeResult({ agent: "beta" })], 11);
    const details = detailsForIds(registry, [a.id, b.id]);
    assert.equal(details.mode, "parallel");
    assert.equal(details.agentScope, "both");
    assert.equal(details.projectAgentsDir, "/tmp/p");
    assert.equal(details.runId, undefined);
    assert.deepEqual(details.results.map((r) => r.agent), ["alpha", "beta"]);
  });

  it("detailsForIds returns empty user-fallback details for unknown or empty ids", () => {
    const registry = new BackgroundRunRegistry();
    assert.deepEqual(detailsForIds(registry, []), {
      mode: "single",
      agentScope: "user",
      projectAgentsDir: null,
      results: [],
      runId: undefined,
    });
    assert.deepEqual(detailsForIds(registry, ["bg-nope"]), {
      mode: "single",
      agentScope: "user",
      projectAgentsDir: null,
      results: [],
      runId: undefined,
    });
  });

  it("backgroundToolResult wraps text and details, setting isError only when true", () => {
    const details = emptyRunDetails("bg-1");
    const ok = backgroundToolResult("fine", details);
    assert.deepEqual(ok, { content: [{ type: "text", text: "fine" }], details });
    assert.equal("isError" in ok, false);

    const err = backgroundToolResult("bad", details, true);
    assert.deepEqual(err, { content: [{ type: "text", text: "bad" }], details, isError: true });
  });

  it("knownIdsText lists ids or says none", () => {
    const registry = new BackgroundRunRegistry();
    assert.equal(knownIdsText(registry), "none");
    const a = startedRun(registry, { startedAt: 1 });
    const b = startedRun(registry, { startedAt: 2 });
    assert.equal(knownIdsText(registry), `${b.id}, ${a.id}`);
  });
});

describe("active-run and footer status formatters", () => {
  it("formatRunIdentifier joins agents with '+' and falls back to unknown", () => {
    const registry = new BackgroundRunRegistry();
    const single = startedRun(registry, { agents: ["scout"] });
    const parallel = startedRun(registry, { mode: "parallel", agents: ["alpha", "beta"] });
    const unnamed = startedRun(registry, { agents: [] });
    assert.equal(formatRunIdentifier(single), "bg-1 scout");
    assert.equal(formatRunIdentifier(parallel), "bg-2 alpha+beta");
    assert.equal(formatRunIdentifier(unnamed), "bg-3 unknown");
  });

  it("formatActiveRunsMessage pluralizes the label and keeps the given order", () => {
    const registry = new BackgroundRunRegistry();
    const first = startedRun(registry, { startedAt: 1, agents: ["builder"] });
    const second = startedRun(registry, {
      startedAt: 2,
      mode: "parallel",
      agents: ["alpha", "beta"],
    });
    const active = registry.activeRuns();
    assert.deepEqual(active.map((run) => run.id), [second.id, first.id]);
    assert.equal(formatActiveRunsMessage([first]), "1 background subagent: bg-1 builder");
    assert.equal(
      formatActiveRunsMessage(active),
      "2 background subagents: bg-2 alpha+beta, bg-1 builder",
    );
    assert.equal(formatActiveRunsMessage([second]), "1 background subagent: bg-2 alpha+beta");
  });

  it("formatSubagentsFooterStatus returns undefined for an empty registry", () => {
    assert.equal(formatSubagentsFooterStatus(new BackgroundRunRegistry()), undefined);
  });

  it("formatSubagentsFooterStatus lists active runs when none finished", () => {
    const registry = new BackgroundRunRegistry();
    startedRun(registry, { startedAt: 1, agents: ["builder"] });
    assert.equal(formatSubagentsFooterStatus(registry), "subagents: 1 running: builder");
    startedRun(registry, {
      startedAt: 2,
      mode: "parallel",
      agents: ["alpha", "beta"],
    });
    assert.equal(
      formatSubagentsFooterStatus(registry),
      "subagents: 2 running: alpha+beta, builder",
    );
  });

  it("formatSubagentsFooterStatus counts finished runs and combines with active ones", () => {
    const registry = new BackgroundRunRegistry();
    const first = startedRun(registry, { startedAt: 1, agents: ["builder"] });
    registry.complete(first.id, [makeResult()], 2_000);
    assert.equal(formatSubagentsFooterStatus(registry), "subagents: 1 done");

    const second = startedRun(registry, { startedAt: 3, agents: ["reviewer"] });
    assert.equal(formatSubagentsFooterStatus(registry), "subagents: 1 done, 1 running: reviewer");

    registry.complete(second.id, [makeResult()], 4_000);
    assert.equal(formatSubagentsFooterStatus(registry), "subagents: 2 done");
  });

  it("formatSubagentsFooterStatus includes activity for one active run", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { startedAt: 1, agents: ["builder"] });
    const activityOf = (id) => (id === run.id ? "bash: sleep 1" : undefined);
    assert.equal(
      formatSubagentsFooterStatus(registry, activityOf),
      "subagents: 1 running: builder (bash: sleep 1)",
    );
  });

  it("formatSubagentsFooterStatus includes activity for two active runs and keeps finished count", () => {
    const registry = new BackgroundRunRegistry();
    const done = startedRun(registry, { startedAt: 1, agents: ["earlier"] });
    registry.complete(done.id, [makeResult()], 2);
    const first = startedRun(registry, { startedAt: 3, agents: ["builder"] });
    const second = startedRun(registry, { startedAt: 4, agents: ["reviewer"] });
    const activities = new Map([
      [first.id, "bash: sleep 1"],
      [second.id, "read: src/a.ts"],
    ]);
    assert.equal(
      formatSubagentsFooterStatus(registry, (id) => activities.get(id)),
      "subagents: 1 done, 2 running: reviewer (read: src/a.ts), builder (bash: sleep 1)",
    );
  });

  it("formatSubagentsFooterStatus leaves runs without activity as plain agent names", () => {
    const registry = new BackgroundRunRegistry();
    const first = startedRun(registry, { startedAt: 1, agents: ["builder"] });
    startedRun(registry, { startedAt: 2, agents: ["reviewer"] });
    assert.equal(
      formatSubagentsFooterStatus(registry, (id) => (id === first.id ? "writing response" : undefined)),
      "subagents: 2 running: reviewer, builder (writing response)",
    );
  });

  it("formatSubagentsFooterStatus names at most two active runs and appends +N more", () => {
    const registry = new BackgroundRunRegistry();
    const a = startedRun(registry, { startedAt: 1, agents: ["alpha"] });
    const b = startedRun(registry, { startedAt: 2, agents: ["beta"] });
    const c = startedRun(registry, { startedAt: 3, agents: ["gamma"] });
    const activities = new Map([
      [a.id, "bash: a"],
      [b.id, "bash: b"],
      [c.id, "bash: c"],
    ]);
    assert.equal(
      formatSubagentsFooterStatus(registry, (id) => activities.get(id)),
      "subagents: 3 running: gamma (bash: c), beta (bash: b), +1 more",
    );
    const done = startedRun(registry, { startedAt: 4, agents: ["earlier"] });
    registry.complete(done.id, [makeResult()], 5);
    assert.equal(
      formatSubagentsFooterStatus(registry, (id) => activities.get(id)),
      "subagents: 1 done, 3 running: gamma (bash: c), beta (bash: b), +1 more",
    );
  });

  it("formatSubagentsFooterStatus supports a parallel run activity", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { mode: "parallel", agents: ["alpha", "beta"] });
    assert.equal(
      formatSubagentsFooterStatus(registry, () => "write: /tmp/out.txt"),
      "subagents: 1 running: alpha+beta (write: /tmp/out.txt)",
    );
    assert.ok(run.id);
  });
});

describe("formatBackgroundFollowUpHeader", () => {
  const headerFor = (registry, id) => formatBackgroundFollowUpHeader(registry.get(id));

  it("names the run and agent for a completed single run", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    registry.complete(run.id, [makeResult()], 2_000);
    assert.equal(headerFor(registry, run.id), "Background subagent bg-1 (scout) completed:");
  });

  it("reports failed for a failed single run without a failure count", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry);
    registry.complete(run.id, [makeFailed()], 2_000);
    assert.equal(headerFor(registry, run.id), "Background subagent bg-1 (scout) failed:");
  });

  it("reports cancelled for a cancelled run", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { mode: "parallel", agents: ["alpha", "beta"] });
    registry.cancel(run.id, 2_000);
    assert.equal(
      headerFor(registry, run.id),
      "Background subagent bg-1 (alpha, beta) cancelled:",
    );
  });

  it("joins every parallel agent name", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { mode: "parallel", agents: ["alpha", "beta", "gamma"] });
    registry.complete(run.id, [makeResult({ agent: "alpha" })], 2_000);
    assert.equal(
      headerFor(registry, run.id),
      "Background subagent bg-1 (alpha, beta, gamma) completed:",
    );
  });

  it("words a partial parallel failure with the failure count", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { mode: "parallel", agents: ["alpha", "beta"] });
    registry.complete(run.id, [makeResult({ agent: "alpha" }), makeFailed({ agent: "beta" })], 2_000);
    assert.equal(
      headerFor(registry, run.id),
      "Background subagent bg-1 (alpha, beta) completed with 1 failure:",
    );
  });

  it("pluralizes the failure count when every parallel task fails", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { mode: "parallel", agents: ["alpha", "beta", "gamma"] });
    registry.complete(
      run.id,
      [
        makeResult({ agent: "alpha" }),
        makeFailed({ agent: "beta" }),
        makeFailed({ agent: "gamma" }),
      ],
      2_000,
    );
    assert.equal(
      headerFor(registry, run.id),
      "Background subagent bg-1 (alpha, beta, gamma) completed with 2 failures:",
    );
  });

  it("uses the plain completed wording for a parallel run with no failures", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { mode: "parallel", agents: ["alpha", "beta"] });
    registry.complete(
      run.id,
      [makeResult({ agent: "alpha" }), makeResult({ agent: "beta" })],
      2_000,
    );
    assert.equal(headerFor(registry, run.id), "Background subagent bg-1 (alpha, beta) completed:");
  });

  it("falls back to unknown when the run has no agent names", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { mode: "parallel", agents: [] });
    registry.complete(run.id, [], 2_000);
    assert.equal(headerFor(registry, run.id), "Background subagent bg-1 (unknown) completed:");
  });

  it("is a single line that ends with a colon and omits the summary body", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { mode: "parallel", agents: ["alpha", "beta"] });
    registry.complete(
      run.id,
      [makeResult({ agent: "alpha" }), makeFailed({ agent: "beta", errorMessage: "kaput" })],
      2_000,
    );
    const stored = registry.get(run.id);
    const header = formatBackgroundFollowUpHeader(stored);
    assert.equal(/[\r\n]/.test(header), false, "header must be one line");
    assert.equal(header.endsWith(":"), true);
    assert.equal(header.includes("Parallel:"), false);
    assert.equal(header.includes("kaput"), false);
    assert.equal(header.includes(summarizeRun(stored)), false);
  });

  it("passes unicode agent names through unchanged", () => {
    const registry = new BackgroundRunRegistry();
    const run = startedRun(registry, { mode: "parallel", agents: ["h\u00e9llo \u{1F680}", "\u4e16\u754c"] });
    registry.complete(run.id, [], 2_000);
    assert.equal(
      headerFor(registry, run.id),
      "Background subagent bg-1 (h\u00e9llo \u{1F680}, \u4e16\u754c) completed:",
    );
  });
});
