// Tests for extensions/subagent/background-progress-runtime.ts.
//
// The JSONL log module is replaced with an in-memory stub for this module so
// the runtime tests never touch /tmp/pi-subagents. Trackers and listeners are
// the real implementations.

import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(
  path.join("extensions", "subagent", "background-progress-runtime.ts"),
);

globalThis.__progressRuntimeLog = {
  logs: new Map(),
  cleanups: [],
};

const STUB_LOG = String.raw`
export const PROGRESS_LOG_DIR = "/tmp/pi-subagents";

export function progressLogPath(runId) {
  return "/tmp/pi-subagents/" + runId + ".jsonl";
}

export function createProgressLog(start) {
  const state = { start, events: [], finishes: [] };
  globalThis.__progressRuntimeLog.logs.set(start.runId, state);
  return {
    path: progressLogPath(start.runId),
    appendEvent(event, timestamp) {
      state.events.push({ event, timestamp });
    },
    finish(finishState, finishedAt) {
      state.finishes.push({ state: finishState, finishedAt });
    },
  };
}

export function cleanupOldProgressLogs(now) {
  globalThis.__progressRuntimeLog.cleanups.push(now);
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "./background-progress-log.ts" &&
      typeof context.parentURL === "string" &&
      context.parentURL.endsWith("/background-progress-runtime.ts")
    ) {
      return { url: "stub:runtime-progress-log", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:runtime-progress-log") {
      return { format: "module", source: STUB_LOG, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { createBackgroundProgressRuntime } = await import(
  pathToFileURL(path.join(AGENT_ROOT, "extensions", "subagent", "background-progress-runtime.ts")).href
);

const logState = globalThis.__progressRuntimeLog;

beforeEach(() => {
  logState.logs.clear();
  logState.cleanups.length = 0;
});

after(() => {
  logState.logs.clear();
  logState.cleanups.length = 0;
});

function makeRun(id, overrides = {}) {
  return {
    id,
    mode: "single",
    agentScope: "user",
    projectAgentsDir: null,
    agents: ["scout"],
    state: "running",
    startedAt: 1_000,
    results: [],
    ...overrides,
  };
}

describe("progress runtime start and record", () => {
  it("start creates a running tracker, starts the log and notifies listeners", () => {
    const runtime = createBackgroundProgressRuntime();
    const calls = [];
    runtime.subscribe("bg-1", () => calls.push("notified"));

    const run = makeRun("bg-1");
    runtime.start(run, "/work", () => assert.fail("unexpected warning"));
    assert.equal(calls.length, 1);

    const tracker = runtime.getTracker("bg-1");
    assert.equal(tracker.state, "running");
    assert.equal(tracker.currentActivity, "writing response");
    assert.deepEqual(tracker.entries, [{ kind: "state", text: "started" }]);
    assert.equal(runtime.activityOf("bg-1"), "writing response");

    const logged = logState.logs.get("bg-1");
    assert.deepEqual(logged.start, {
      runId: "bg-1",
      mode: "single",
      agents: ["scout"],
      cwd: "/work",
      startedAt: 1_000,
    });
    run.agents.push("mutated");
    assert.deepEqual(logged.start.agents, ["scout"], "start data must be copied");
  });

  it("record appends to tracker and log with the injected clock and notifies", () => {
    let now = 5_000;
    const runtime = createBackgroundProgressRuntime({ clock: () => now });
    const calls = [];
    runtime.start(makeRun("bg-1"), "/work", () => assert.fail("unexpected warning"));
    runtime.subscribe("bg-1", () => calls.push(now));

    runtime.record("bg-1", { type: "tool_start", tool: "bash", summary: "bash: sleep 1" });
    assert.equal(runtime.activityOf("bg-1"), "bash: sleep 1");
    assert.deepEqual(runtime.getTracker("bg-1").entries.at(-1), {
      kind: "tool_start",
      text: "bash: sleep 1",
    });
    now = 6_000;
    runtime.record("bg-1", { type: "tool_end", tool: "bash", ok: true, text: "out" });
    assert.equal(runtime.activityOf("bg-1"), "writing response");
    assert.deepEqual(calls, [5_000, 6_000]);

    const logged = logState.logs.get("bg-1");
    assert.deepEqual(logged.events, [
      {
        event: { type: "tool_start", tool: "bash", summary: "bash: sleep 1" },
        timestamp: 5_000,
      },
      {
        event: { type: "tool_end", tool: "bash", ok: true, text: "out" },
        timestamp: 6_000,
      },
    ]);
  });

  it("record ignores unknown runs without notifying or writing", () => {
    const runtime = createBackgroundProgressRuntime();
    const calls = [];
    runtime.subscribe("bg-unknown", () => calls.push("notified"));
    runtime.record("bg-unknown", { type: "assistant_text", text: "hello" });
    assert.deepEqual(calls, []);
    assert.equal(runtime.getTracker("bg-unknown"), undefined);
    assert.equal(runtime.activityOf("bg-unknown"), undefined);
    assert.equal(logState.logs.size, 0);
  });

  it("honours maxEntries when tracking progress", () => {
    const runtime = createBackgroundProgressRuntime({ maxEntries: 2 });
    runtime.start(makeRun("bg-1"), "/work", () => assert.fail("unexpected warning"));
    for (const text of ["a", "b", "c"]) {
      runtime.record("bg-1", { type: "assistant_text", text });
    }
    assert.deepEqual(runtime.getTracker("bg-1").entries.map((entry) => entry.text), ["b", "c"]);
  });
});

describe("progress runtime finish and lookup", () => {
  it("finish updates the tracker, logs the finish once and notifies", () => {
    let now = 8_000;
    const runtime = createBackgroundProgressRuntime({ clock: () => now });
    runtime.start(makeRun("bg-1"), "/work", () => assert.fail("unexpected warning"));
    const calls = [];
    runtime.subscribe("bg-1", () => calls.push(now));

    runtime.finish("bg-1", "running");
    assert.equal(runtime.getTracker("bg-1").state, "running");
    assert.equal(logState.logs.get("bg-1").finishes.length, 0);
    assert.deepEqual(calls, []);

    runtime.finish("bg-1", "completed", "ok");
    const tracker = runtime.getTracker("bg-1");
    assert.equal(tracker.state, "completed");
    assert.equal(runtime.activityOf("bg-1"), undefined);
    assert.deepEqual(tracker.entries.at(-1), { kind: "state", text: "completed: ok" });
    assert.deepEqual(logState.logs.get("bg-1").finishes, [
      { state: "completed", finishedAt: 8_000 },
    ]);
    assert.deepEqual(calls, [8_000]);

    runtime.finish("bg-1", "failed", undefined, 9_000);
    assert.equal(tracker.state, "completed", "a repeated finish must not change state");
    assert.equal(logState.logs.get("bg-1").finishes.length, 1, "log is closed after the first finish");
  });

  it("finish uses an explicit timestamp when provided and notifies for unknown runs", () => {
    const runtime = createBackgroundProgressRuntime({ clock: () => 111 });
    runtime.start(makeRun("bg-1"), "/work", () => assert.fail("unexpected warning"));
    runtime.finish("bg-1", "cancelled", undefined, 999);
    assert.deepEqual(logState.logs.get("bg-1").finishes, [
      { state: "cancelled", finishedAt: 999 },
    ]);
    const calls = [];
    runtime.subscribe("bg-unknown", () => calls.push("notified"));
    runtime.finish("bg-unknown", "completed");
    assert.deepEqual(calls, ["notified"]);
  });
});

describe("progress runtime listeners, prune and cleanup", () => {
  it("notifies only listeners of the matching run and honours unsubscribes", () => {
    const runtime = createBackgroundProgressRuntime();
    runtime.start(makeRun("bg-1"), "/work", () => assert.fail("unexpected warning"));
    runtime.start(makeRun("bg-2"), "/work", () => assert.fail("unexpected warning"));
    const calls = [];
    const first = () => calls.push("first");
    const second = () => calls.push("second");
    const other = () => calls.push("other");
    const unsubscribeFirst = runtime.subscribe("bg-1", first);
    runtime.subscribe("bg-1", second);
    runtime.subscribe("bg-1", first);
    runtime.subscribe("bg-2", other);

    runtime.record("bg-1", { type: "assistant_text", text: "a" });
    assert.deepEqual(calls.sort(), ["first", "second"]);
    calls.length = 0;

    unsubscribeFirst();
    runtime.record("bg-1", { type: "assistant_text", text: "b" });
    assert.deepEqual(calls, ["second"]);
    unsubscribeFirst();
    calls.length = 0;

    runtime.subscribe("bg-1", () => {});
    runtime.record("bg-1", { type: "assistant_text", text: "c" });
    assert.deepEqual(calls, ["second"]);
  });

  it("prune removes trackers and listeners for unknown runs and keeps valid ones", () => {
    const runtime = createBackgroundProgressRuntime();
    runtime.start(makeRun("bg-1"), "/work", () => assert.fail("unexpected warning"));
    runtime.start(makeRun("bg-2"), "/work", () => assert.fail("unexpected warning"));
    const calls = [];
    runtime.subscribe("bg-1", () => calls.push("bg-1"));
    runtime.subscribe("bg-2", () => calls.push("bg-2"));

    runtime.prune(["bg-2"]);
    assert.equal(runtime.getTracker("bg-1"), undefined);
    assert.equal(runtime.activityOf("bg-1"), undefined);
    assert.notEqual(runtime.getTracker("bg-2"), undefined);

    runtime.record("bg-1", { type: "assistant_text", text: "ignored" });
    runtime.record("bg-2", { type: "assistant_text", text: "kept" });
    assert.deepEqual(calls, ["bg-2"]);

    calls.length = 0;
    runtime.prune([]);
    assert.equal(runtime.getTracker("bg-2"), undefined);
    runtime.record("bg-2", { type: "assistant_text", text: "ignored" });
    assert.deepEqual(calls, [], "prune must drop listeners too");
  });

  it("prune after finish removes the tracker and keeps finished activity undefined", () => {
    const runtime = createBackgroundProgressRuntime();
    runtime.start(makeRun("bg-1"), "/work", () => assert.fail("unexpected warning"));
    runtime.finish("bg-1", "failed", "1/1 failed", 2_000);
    assert.equal(runtime.activityOf("bg-1"), undefined);
    runtime.prune([]);
    assert.equal(runtime.getTracker("bg-1"), undefined);
  });

  it("cleanup forwards the provided now or the injected clock", () => {
    const runtime = createBackgroundProgressRuntime({ clock: () => 12_345 });
    runtime.cleanup();
    runtime.cleanup(99);
    assert.deepEqual(logState.cleanups, [12_345, 99]);
  });
});
