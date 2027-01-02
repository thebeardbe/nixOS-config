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
  logs: [],
  cleanups: [],
};

const STUB_LOG = String.raw`
export const PROGRESS_LOG_DIR = "/tmp/pi-subagents";

export function progressLogPath(instanceId, runId) {
  return "/tmp/pi-subagents/" + instanceId + "-" + runId + ".jsonl";
}

export function createProgressLog(start) {
  const state = { start, events: [], finishes: [], path: progressLogPath(start.instanceId, start.runId) };
  globalThis.__progressRuntimeLog.logs.push(state);
  return {
    path: state.path,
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

const { createBackgroundProgressRuntime, createInstanceId } = await import(
  pathToFileURL(path.join(AGENT_ROOT, "extensions", "subagent", "background-progress-runtime.ts")).href
);

const logState = globalThis.__progressRuntimeLog;

beforeEach(() => {
  logState.logs.length = 0;
  logState.cleanups.length = 0;
});

after(() => {
  logState.logs.length = 0;
  logState.cleanups.length = 0;
});

const makeRuntime = (options = {}) =>
  createBackgroundProgressRuntime({ instanceId: "inst-test", ...options });

const logFor = (runId, instanceId) => {
  const matches = logState.logs.filter(
    (entry) =>
      entry.start.runId === runId &&
      (instanceId === undefined || entry.start.instanceId === instanceId),
  );
  assert.equal(matches.length, 1, `expected one log for ${runId}`);
  return matches[0];
};

describe("progress runtime instanceId requirement", () => {
  it("requires a non-empty instanceId option", () => {
    for (const options of [undefined, {}, { instanceId: "" }, { instanceId: undefined }]) {
      const invoke =
        options === undefined
          ? () => createBackgroundProgressRuntime()
          : () => createBackgroundProgressRuntime(options);
      assert.throws(invoke, /createBackgroundProgressRuntime requires the "instanceId" option/);
    }
  });
});

describe("instance id generation", () => {
  it("is lowercase alnum and starts with the pid base36 component", () => {
    const pidPart = process.pid.toString(36);
    const id = createInstanceId();
    assert.match(id, /^[a-z0-9]+$/);
    assert.equal(id.startsWith(pidPart), true);
    const suffix = id.slice(pidPart.length);
    assert.match(suffix, /^[0-9a-f]+$/);
    assert.ok(suffix.length > 0, "expected a random hex suffix");
  });

  it("uses a different random part between calls", () => {
    const pidPart = process.pid.toString(36);
    const ids = Array.from({ length: 8 }, () => createInstanceId());
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) {
      assert.match(id, /^[a-z0-9]+$/);
      assert.equal(id.startsWith(pidPart), true);
      assert.match(id.slice(pidPart.length), /^[0-9a-f]+$/);
    }
  });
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
    const runtime = makeRuntime();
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

    const logged = logFor("bg-1", "inst-test");
    assert.equal(logged.path, "/tmp/pi-subagents/inst-test-bg-1.jsonl");
    assert.deepEqual(logged.start, {
      instanceId: "inst-test",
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
    const runtime = makeRuntime({ clock: () => now });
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

    const logged = logFor("bg-1");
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
    const runtime = makeRuntime();
    const calls = [];
    runtime.subscribe("bg-unknown", () => calls.push("notified"));
    runtime.record("bg-unknown", { type: "assistant_text", text: "hello" });
    assert.deepEqual(calls, []);
    assert.equal(runtime.getTracker("bg-unknown"), undefined);
    assert.equal(runtime.activityOf("bg-unknown"), undefined);
    assert.equal(logState.logs.length, 0);
  });

  it("honours maxEntries when tracking progress", () => {
    const runtime = makeRuntime({ maxEntries: 2 });
    runtime.start(makeRun("bg-1"), "/work", () => assert.fail("unexpected warning"));
    for (const text of ["a", "b", "c"]) {
      runtime.record("bg-1", { type: "assistant_text", text });
    }
    assert.deepEqual(runtime.getTracker("bg-1").entries.map((entry) => entry.text), ["b", "c"]);
  });
});

describe("progress runtime cross-instance collision regression", () => {
  it("keeps logs, trackers and listeners isolated for two runtimes sharing one runId", () => {
    const runtimeA = makeRuntime({ instanceId: "inst-a" });
    const runtimeB = makeRuntime({ instanceId: "inst-b" });
    runtimeA.start(makeRun("bg-1", { startedAt: 1_000 }), "/work/a", () =>
      assert.fail("unexpected warning"),
    );
    runtimeB.start(makeRun("bg-1", { startedAt: 2_000 }), "/work/b", () =>
      assert.fail("unexpected warning"),
    );

    assert.equal(logState.logs.length, 2);
    const logA = logFor("bg-1", "inst-a");
    const logB = logFor("bg-1", "inst-b");
    assert.notEqual(logA.path, logB.path);
    assert.equal(logA.path, "/tmp/pi-subagents/inst-a-bg-1.jsonl");
    assert.equal(logB.path, "/tmp/pi-subagents/inst-b-bg-1.jsonl");
    assert.equal(logA.start.cwd, "/work/a");
    assert.equal(logB.start.cwd, "/work/b");
    assert.notEqual(runtimeA.getTracker("bg-1"), runtimeB.getTracker("bg-1"));

    const callsA = [];
    const callsB = [];
    runtimeA.subscribe("bg-1", () => callsA.push("a"));
    runtimeB.subscribe("bg-1", () => callsB.push("b"));

    runtimeA.record("bg-1", { type: "assistant_text", text: "only-a" });
    assert.deepEqual(logA.events.map((entry) => entry.event.text), ["only-a"]);
    assert.deepEqual(logB.events, []);
    assert.deepEqual(callsA, ["a"]);
    assert.deepEqual(callsB, []);
    assert.deepEqual(
      runtimeB.getTracker("bg-1").entries.map((entry) => entry.text),
      ["started"],
    );

    runtimeA.finish("bg-1", "completed", undefined, 3_000);
    assert.equal(logA.finishes.length, 1);
    assert.equal(logB.finishes.length, 0);
    assert.equal(runtimeA.getTracker("bg-1").state, "completed");
    assert.equal(runtimeB.getTracker("bg-1").state, "running");
    assert.deepEqual(callsA, ["a", "a"]);
    assert.deepEqual(callsB, []);

    runtimeB.record("bg-1", { type: "assistant_text", text: "only-b" });
    assert.deepEqual(logA.events.map((entry) => entry.event.text), ["only-a"]);
    assert.deepEqual(logB.events.map((entry) => entry.event.text), ["only-b"]);
    assert.deepEqual(callsB, ["b"]);
  });
});

describe("progress runtime finish and lookup", () => {
  it("finish updates the tracker, logs the finish once and notifies", () => {
    let now = 8_000;
    const runtime = makeRuntime({ clock: () => now });
    runtime.start(makeRun("bg-1"), "/work", () => assert.fail("unexpected warning"));
    const calls = [];
    runtime.subscribe("bg-1", () => calls.push(now));

    runtime.finish("bg-1", "running");
    assert.equal(runtime.getTracker("bg-1").state, "running");
    assert.equal(logFor("bg-1").finishes.length, 0);
    assert.deepEqual(calls, []);

    runtime.finish("bg-1", "completed", "ok");
    const tracker = runtime.getTracker("bg-1");
    assert.equal(tracker.state, "completed");
    assert.equal(runtime.activityOf("bg-1"), undefined);
    assert.deepEqual(tracker.entries.at(-1), { kind: "state", text: "completed: ok" });
    assert.deepEqual(logFor("bg-1").finishes, [
      { state: "completed", finishedAt: 8_000 },
    ]);
    assert.deepEqual(calls, [8_000]);

    runtime.finish("bg-1", "failed", undefined, 9_000);
    assert.equal(tracker.state, "completed", "a repeated finish must not change state");
    assert.equal(logFor("bg-1").finishes.length, 1, "log is closed after the first finish");
  });

  it("finish uses an explicit timestamp when provided and notifies for unknown runs", () => {
    const runtime = makeRuntime({ clock: () => 111 });
    runtime.start(makeRun("bg-1"), "/work", () => assert.fail("unexpected warning"));
    runtime.finish("bg-1", "cancelled", undefined, 999);
    assert.deepEqual(logFor("bg-1").finishes, [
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
    const runtime = makeRuntime();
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
    const runtime = makeRuntime();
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
    const runtime = makeRuntime();
    runtime.start(makeRun("bg-1"), "/work", () => assert.fail("unexpected warning"));
    runtime.finish("bg-1", "failed", "1/1 failed", 2_000);
    assert.equal(runtime.activityOf("bg-1"), undefined);
    runtime.prune([]);
    assert.equal(runtime.getTracker("bg-1"), undefined);
  });

  it("cleanup forwards the provided now or the injected clock", () => {
    const runtime = makeRuntime({ clock: () => 12_345 });
    runtime.cleanup();
    runtime.cleanup(99);
    assert.deepEqual(logState.cleanups, [12_345, 99]);
  });
});
