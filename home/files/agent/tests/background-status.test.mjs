// Tests for extensions/subagent/background-status.ts.
//
// The controller is driven with a real registry and a fake tool context. A
// module hook wraps the real program-status writer, forcing a TTY only for the
// synchronous gated call and capturing the OSC 7501 sequence it emits. The 0ms
// deferral is awaited with a timer callback rather than a fixed sleep.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(path.join("extensions", "subagent", "background-status.ts"));
const load = (relative) => import(pathToFileURL(path.join(AGENT_ROOT, relative)).href);

const actualProgramStatusUrl = pathToFileURL(
  path.join(AGENT_ROOT, "extensions", "subagent", "program-status.ts"),
).href;

globalThis.__bgStatusCalls = [];

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "./program-status.ts" &&
      typeof context.parentURL === "string" &&
      context.parentURL.endsWith("/background-status.ts")
    ) {
      return { url: "stub:program-status", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:program-status") {
      return {
        format: "module",
        source: `
import { writeProgramStatus as actual } from ${JSON.stringify(actualProgramStatusUrl)};
export function writeProgramStatus(status, mode) {
  const writeDesc = Object.getOwnPropertyDescriptor(process.stdout, "write");
  const ttyDesc = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const writes = [];
  Object.defineProperty(process.stdout, "write", {
    configurable: true,
    writable: true,
    value(chunk) { writes.push(String(chunk)); return true; },
  });
  Object.defineProperty(process.stdout, "isTTY", {
    configurable: true,
    writable: true,
    value: true,
  });
  let result = false;
  try {
    result = actual(status, mode);
  } finally {
    if (writeDesc) Object.defineProperty(process.stdout, "write", writeDesc);
    else delete process.stdout.write;
    if (ttyDesc) Object.defineProperty(process.stdout, "isTTY", ttyDesc);
    else delete process.stdout.isTTY;
  }
  globalThis.__bgStatusCalls.push({ status, mode, result, writes });
  return result;
}
`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { BackgroundRunRegistry } = await load(
  path.join("extensions", "subagent", "background-registry.ts"),
);
const { createBackgroundStatus } = await load(
  path.join("extensions", "subagent", "background-status.ts"),
);

function setEnv(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function parseStatus(sequence) {
  const match = /^\x1b\]7501;state=([^:]+):app=([^:]+)(?::msg=([A-Za-z0-9+/=]+))?\x1b\\$/.exec(sequence);
  assert.ok(match, `unexpected OSC 7501 sequence: ${JSON.stringify(sequence)}`);
  const status = { state: match[1], app: match[2] };
  if (match[3] !== undefined) {
    status.message = Buffer.from(match[3], "base64").toString("utf8");
  }
  return status;
}

const calls = () => globalThis.__bgStatusCalls;
const writes = () => calls().flatMap((call) => call.writes.map(parseStatus));
const resetWrites = () => {
  globalThis.__bgStatusCalls.length = 0;
};

function makeContext(options = {}) {
  const statuses = [];
  const notifications = [];
  const ctx = {
    cwd: "/tmp",
    mode: options.mode ?? "tui",
    ui: {
      setStatus(key, value) {
        statuses.push({ key, value });
      },
      notify(text, level) {
        notifications.push({ text, level });
      },
    },
  };
  return { ctx, statuses, notifications };
}

function makeController(t, registry = new BackgroundRunRegistry(), env = { hc: "herdr-test" }, options = {}) {
  resetWrites();
  const originalStatus = process.env.PI_PROGRAM_STATUS;
  const originalHerdrId = process.env.HC_TERMINAL_ID;
  setEnv("PI_PROGRAM_STATUS", env.pi);
  setEnv("HC_TERMINAL_ID", env.hc);
  const restore = () => {
    setEnv("PI_PROGRAM_STATUS", originalStatus);
    setEnv("HC_TERMINAL_ID", originalHerdrId);
  };
  let status;
  try {
    status = createBackgroundStatus(registry, options);
  } catch (error) {
    restore();
    throw error;
  }
  t.after(() => {
    status.shutdown();
    restore();
  });
  return { registry, status };
}

function startRun(registry, overrides = {}) {
  const started = registry.start({
    mode: "single",
    agentScope: "user",
    projectAgentsDir: null,
    agents: ["builder"],
    startedAt: 1_000,
    ...overrides,
  });
  assert.equal(started.ok, true, "expected run to start");
  return started.run;
}

describe("background status controller", () => {
  it("writes a working report naming the run after the deferred tick when pi settles", async (t) => {
    const { registry, status } = makeController(t);
    const { ctx } = makeContext();
    status.captureContext(ctx);
    startRun(registry, { agents: ["builder"] });

    status.setPiAgentActive(false);
    status.scheduleUpdate();
    assert.deepEqual(writes(), [], "the report must wait for the deferred tick");
    await delay(0);

    assert.deepEqual(writes(), [
      {
        state: "working",
        app: "pi",
        message: "1 background subagent: bg-1 builder",
      },
    ]);
    assert.equal(writes()[0].app, "pi");
  });

  it("names every active background run in the working message", async (t) => {
    const { registry, status } = makeController(t);
    const { ctx } = makeContext();
    status.captureContext(ctx);
    startRun(registry, { agents: ["builder"], startedAt: 1 });
    startRun(registry, {
      mode: "parallel",
      agents: ["alpha", "beta"],
      startedAt: 2,
    });

    status.setPiAgentActive(false);
    status.scheduleUpdate();
    await delay(0);

    assert.deepEqual(writes(), [
      {
        state: "working",
        app: "pi",
        message: "2 background subagents: bg-2 alpha+beta, bg-1 builder",
      },
    ]);
  });

  it("reports done when the last run finishes while pi is idle", async (t) => {
    const { registry, status } = makeController(t);
    const { ctx } = makeContext();
    status.captureContext(ctx);
    const run = startRun(registry);

    status.setPiAgentActive(false);
    status.scheduleUpdate();
    await delay(0);
    assert.equal(writes().length, 1);
    assert.equal(writes()[0].state, "working");
    resetWrites();

    registry.complete(run.id, [], 2_000);
    status.onFinished();
    await delay(0);
    assert.deepEqual(writes(), [{ state: "done", app: "pi" }]);

    status.onFinished();
    await delay(0);
    assert.deepEqual(writes(), [{ state: "done", app: "pi" }], "a repeated idle update must not write done again");
  });

  it("does not override pi's report while pi is active", async (t) => {
    const { registry, status } = makeController(t);
    const { ctx } = makeContext();
    status.captureContext(ctx);
    const run = startRun(registry);

    status.setPiAgentActive(true);
    status.scheduleUpdate();
    await delay(0);
    assert.deepEqual(writes(), [], "no working report while pi is in a run");

    registry.complete(run.id, [], 2_000);
    status.onFinished();
    await delay(0);
    assert.deepEqual(writes(), [], "no done report overriding pi's own report");
  });

  it("clears the pending timer on shutdown so no deferred write lands", async (t) => {
    const { registry, status } = makeController(t);
    const { ctx } = makeContext();
    status.captureContext(ctx);
    startRun(registry);

    status.setPiAgentActive(false);
    status.scheduleUpdate();
    status.shutdown();
    await delay(0);

    assert.deepEqual(writes(), []);
  });

  it("ignores later schedule updates after shutdown", async (t) => {
    const { registry, status } = makeController(t);
    const { ctx } = makeContext();
    status.captureContext(ctx);
    startRun(registry);

    status.shutdown();
    status.setPiAgentActive(false);
    status.scheduleUpdate();
    await delay(0);

    assert.deepEqual(writes(), []);
  });

  it("writes one final done through the gate on shutdown when it overrode the status, then stops writes and footer updates", async (t) => {
    const { registry, status } = makeController(t, new BackgroundRunRegistry(), { pi: "1" });
    const { ctx, statuses } = makeContext();
    status.captureContext(ctx);
    startRun(registry);

    status.setPiAgentActive(false);
    status.scheduleUpdate();
    await delay(0);
    assert.deepEqual(writes(), [
      {
        state: "working",
        app: "pi",
        message: "1 background subagent: bg-1 builder",
      },
    ]);
    resetWrites();
    const footerCountBeforeShutdown = statuses.length;

    status.shutdown();
    assert.deepEqual(calls().map((call) => call.mode), ["tui"]);
    assert.deepEqual(writes(), [{ state: "done", app: "pi" }]);

    await delay(0);
    status.scheduleUpdate();
    status.onStarted();
    status.onFinished();
    status.shutdown();
    await delay(0);

    assert.deepEqual(writes(), [{ state: "done", app: "pi" }], "no further program status writes after shutdown");
    assert.equal(
      statuses.length,
      footerCountBeforeShutdown,
      "no further footer updates after shutdown",
    );
  });

  it("does not write done on shutdown after a suppressed working write, even once writes are allowed", async (t) => {
    const { registry, status } = makeController(t, new BackgroundRunRegistry(), {
      pi: "0",
      hc: "herdr-test",
    });
    const { ctx } = makeContext();
    status.captureContext(ctx);
    startRun(registry);

    status.setPiAgentActive(false);
    status.scheduleUpdate();
    await delay(0);
    assert.deepEqual(writes(), []);
    assert.deepEqual(
      calls().map((call) => ({ state: call.status.state, result: call.result })),
      [{ state: "working", result: false }],
      "the working write must actually have been attempted and suppressed",
    );

    process.env.PI_PROGRAM_STATUS = "1";
    status.shutdown();
    assert.deepEqual(calls().map((call) => call.status.state), ["working"]);
    assert.deepEqual(writes(), [], "shutdown must not write done after a suppressed working report");
  });

  it("does not write a final done on shutdown when the status was never overridden", async (t) => {
    const { status } = makeController(t);
    const { ctx } = makeContext();
    status.captureContext(ctx);

    status.shutdown();
    assert.deepEqual(writes(), []);
  });

  it("suppresses working and shutdown done when PI_PROGRAM_STATUS is 0 despite HC_TERMINAL_ID", async (t) => {
    const { registry, status } = makeController(t, new BackgroundRunRegistry(), {
      pi: "0",
      hc: "herdr-test",
    });
    const { ctx } = makeContext();
    status.captureContext(ctx);
    startRun(registry);

    status.setPiAgentActive(false);
    status.scheduleUpdate();
    await delay(0);
    assert.deepEqual(writes(), []);

    status.shutdown();
    assert.deepEqual(writes(), []);
  });

  it("suppresses working and shutdown done outside TUI mode even with opt-in", async (t) => {
    const { registry, status } = makeController(t, new BackgroundRunRegistry(), { pi: "1" });
    const { ctx } = makeContext({ mode: "print" });
    status.captureContext(ctx);
    startRun(registry);

    status.setPiAgentActive(false);
    status.scheduleUpdate();
    await delay(0);
    assert.deepEqual(writes(), []);

    status.shutdown();
    assert.deepEqual(writes(), []);
  });

  it("sets footer status to the active runs text on start and done text on finish", (t) => {
    const { registry, status } = makeController(t);
    const { ctx, statuses } = makeContext();
    status.captureContext(ctx);

    const run = startRun(registry, { agents: ["builder"] });
    status.onStarted();
    assert.deepEqual(statuses.at(-1), {
      key: "subagents",
      value: "subagents: 1 running: builder",
    });

    registry.complete(run.id, [], 2_000);
    status.onFinished();
    assert.deepEqual(statuses.at(-1), { key: "subagents", value: "subagents: 1 done" });
  });

  it("clears footer status with undefined when no runs remain", (t) => {
    const registry = new BackgroundRunRegistry(8, 0);
    const { status } = makeController(t, registry);
    const { ctx, statuses } = makeContext();
    status.captureContext(ctx);

    status.onStarted();
    assert.deepEqual(statuses.at(-1), { key: "subagents", value: undefined });

    const run = startRun(registry, { agents: ["builder"] });
    status.onStarted();
    assert.deepEqual(statuses.at(-1), {
      key: "subagents",
      value: "subagents: 1 running: builder",
    });

    registry.complete(run.id, [], 2_000);
    status.onFinished();
    assert.deepEqual(statuses.at(-1), { key: "subagents", value: undefined });
  });

  it("includes the current activity in the footer from activityOf", (t) => {
    const registry = new BackgroundRunRegistry();
    const activities = new Map();
    const { status } = makeController(t, registry, { hc: "herdr-test" }, {
      activityOf: (runId) => activities.get(runId),
    });
    const { ctx, statuses } = makeContext();
    status.captureContext(ctx);
    const first = startRun(registry, { startedAt: 1, agents: ["builder"] });
    const second = startRun(registry, { startedAt: 2, agents: ["reviewer"] });
    activities.set(first.id, "bash: sleep 1");
    activities.set(second.id, "read: src/a.ts");

    status.onStarted();
    assert.deepEqual(statuses.at(-1), {
      key: "subagents",
      value: "subagents: 2 running: reviewer (read: src/a.ts), builder (bash: sleep 1)",
    });
  });

  it("throttles activity footer repaints to at most one per 250ms and uses the latest activity", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const registry = new BackgroundRunRegistry();
    let activity = "bash: one";
    const { status } = makeController(t, registry, { hc: "herdr-test" }, {
      activityOf: () => activity,
    });
    const { ctx, statuses } = makeContext();
    status.captureContext(ctx);
    const run = startRun(registry, { agents: ["builder"] });
    status.onStarted();
    assert.equal(statuses.at(-1).value, "subagents: 1 running: builder (bash: one)");
    const afterStart = statuses.length;

    activity = "bash: two";
    status.onActivity();
    assert.equal(statuses.length, afterStart, "an activity update within 250ms is deferred");
    activity = "bash: three";
    status.onActivity();
    assert.equal(statuses.length, afterStart, "further updates while one is pending do not repaint");

    t.mock.timers.tick(249);
    assert.equal(statuses.length, afterStart);
    activity = "bash: four";
    t.mock.timers.tick(1);
    assert.equal(statuses.length, afterStart + 1);
    assert.equal(statuses.at(-1).value, "subagents: 1 running: builder (bash: four)");

    activity = "bash: five";
    status.onActivity();
    assert.equal(statuses.length, afterStart + 1);
    t.mock.timers.tick(250);
    assert.equal(statuses.length, afterStart + 2);
    assert.equal(statuses.at(-1).value, "subagents: 1 running: builder (bash: five)");

    t.mock.timers.tick(250);
    activity = "bash: six";
    status.onActivity();
    assert.equal(statuses.length, afterStart + 3, "an update at the 250ms boundary repaints immediately");
    assert.equal(statuses.at(-1).value, "subagents: 1 running: builder (bash: six)");
    assert.equal(registry.get(run.id).state, "running");
  });

  it("start and finish footer repaints are immediate even right after an activity update", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const registry = new BackgroundRunRegistry();
    let activity = "bash: one";
    const { status } = makeController(t, registry, { hc: "herdr-test" }, {
      activityOf: () => activity,
    });
    const { ctx, statuses } = makeContext();
    status.captureContext(ctx);
    const run = startRun(registry);
    status.onStarted();
    const startCount = statuses.length;

    activity = "bash: two";
    status.onActivity();
    assert.equal(statuses.length, startCount, "activity within the window is deferred");
    registry.complete(run.id, [], 2_000);
    status.onFinished();
    assert.equal(statuses.length, startCount + 1, "a finish repaint must not wait for the throttle timer");
    assert.equal(statuses.at(-1).value, "subagents: 1 done");
    t.mock.timers.tick(250);
    assert.equal(statuses.length, startCount + 1, "the cleared pending activity timer must not fire");
  });

  it("guards footer status updates when the context has no usable ui", (t) => {
    const { status } = makeController(t);
    assert.doesNotThrow(() => status.onStarted());
    status.captureContext({ cwd: "/tmp" });
    assert.doesNotThrow(() => status.onStarted());
    status.captureContext({ cwd: "/tmp", ui: {} });
    assert.doesNotThrow(() => status.onFinished());
  });
});
