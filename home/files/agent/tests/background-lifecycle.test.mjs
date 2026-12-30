// Tests for extensions/subagent/background-lifecycle.ts.
//
// Driven with a stub sink, a fake clock and a real BackgroundRunRegistry: no
// pi runtime, child process or network is involved.
//
// Run with:  node --test tests/background-lifecycle.test.mjs

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(
  path.join("extensions", "subagent", "background-lifecycle.ts"),
);

const load = (relative) => import(pathToFileURL(path.join(AGENT_ROOT, relative)).href);

const {
  createBackgroundLifecycle,
  SUBAGENT_COMPLETED_EVENT,
  BACKGROUND_MESSAGE_TYPE,
} = await load(path.join("extensions", "subagent", "background-lifecycle.ts"));

const { BackgroundRunRegistry } = await load(
  path.join("extensions", "subagent", "background-registry.ts"),
);

const { formatBackgroundFollowUpHeader, summarizeRun } = await load(
  path.join("extensions", "subagent", "background-helpers.ts"),
);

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

const FOLLOW_UP_OPTIONS = { deliverAs: "followUp", triggerTurn: true };

function makeSink() {
  const calls = [];
  return {
    calls,
    emit(eventName, payload) {
      calls.push({ type: "emit", eventName, payload });
    },
    sendMessage(message, options) {
      calls.push({ type: "message", message, options });
    },
  };
}

function setup({ maxActive, now = 5_000 } = {}) {
  const sink = makeSink();
  const registry = new BackgroundRunRegistry(maxActive);
  const clockState = { now, calls: 0 };
  const clock = () => {
    clockState.calls++;
    return clockState.now;
  };
  const lifecycle = createBackgroundLifecycle({ sink, clock, registry });
  return { sink, registry, lifecycle, clockState };
}

const emitCalls = (sink) => sink.calls.filter((call) => call.type === "emit");
const messageCalls = (sink) => sink.calls.filter((call) => call.type === "message");

function startRun(lifecycle, overrides = {}) {
  const started = lifecycle.start(startInput(overrides));
  assert.equal(started.ok, true, "expected run to start");
  return started;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("constants", () => {
  it("exposes the event name and message customType", () => {
    assert.equal(SUBAGENT_COMPLETED_EVENT, "subagent:completed");
    assert.equal(BACKGROUND_MESSAGE_TYPE, "subagent.background");
  });
});

describe("start", () => {
  it("registers the run and attaches a fresh AbortController", () => {
    const { lifecycle, registry } = setup();
    const started = startRun(lifecycle, {
      mode: "parallel",
      agentScope: "both",
      projectAgentsDir: "/tmp/agents",
      agents: ["alpha", "beta"],
      startedAt: 4_200,
    });
    assert.equal(started.run.id, "bg-1");
    assert.equal(started.run.state, "running");
    assert.equal(started.run.mode, "parallel");
    assert.equal(started.run.agentScope, "both");
    assert.equal(started.run.projectAgentsDir, "/tmp/agents");
    assert.deepEqual(started.run.agents, ["alpha", "beta"]);
    assert.equal(started.run.startedAt, 4_200);
    assert.equal(registry.get("bg-1"), started.run);
    assert.ok(started.controller instanceof AbortController);
    assert.equal(started.controller.signal.aborted, false);
    assert.equal(lifecycle.getController("bg-1"), started.controller);
  });

  it("gives each started run its own controller", () => {
    const { lifecycle } = setup();
    const first = startRun(lifecycle);
    const second = startRun(lifecycle);
    assert.notEqual(first.controller, second.controller);
    assert.equal(lifecycle.getController("bg-1"), first.controller);
    assert.equal(lifecycle.getController("bg-2"), second.controller);
  });

  it("propagates a registry refusal with the same reason and creates no controller", () => {
    const { lifecycle, registry, sink } = setup({ maxActive: 1 });
    startRun(lifecycle);
    const refused = lifecycle.start(startInput({ startedAt: 2_000 }));
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, registry.start(startInput({ startedAt: 2_000 })).reason);
    assert.match(refused.reason, /limit 1/);
    assert.equal(lifecycle.getController("bg-2"), undefined);
    assert.equal(registry.get("bg-2"), undefined);
    assert.equal(registry.activeRuns().length, 1);
    assert.equal(sink.calls.length, 0);
  });
});

describe("registerController and getController", () => {
  it("returns false for an unknown run and registers nothing", () => {
    const { lifecycle } = setup();
    const controller = new AbortController();
    assert.equal(lifecycle.registerController("bg-404", controller), false);
    assert.equal(lifecycle.getController("bg-404"), undefined);
  });

  it("attaches a controller to a known run and replaces an existing one", () => {
    const { lifecycle, registry } = setup();
    const started = startRun(lifecycle);
    const replacement = new AbortController();
    assert.equal(lifecycle.registerController(started.run.id, replacement), true);
    assert.equal(lifecycle.getController(started.run.id), replacement);

    assert.equal(lifecycle.registerController(started.run.id, started.controller), true);
    assert.equal(lifecycle.getController(started.run.id), started.controller);

    lifecycle.recordOutcome(started.run.id, { state: "completed", results: [makeResult()] });
    assert.equal(lifecycle.getController(started.run.id), undefined);
    assert.equal(lifecycle.registerController(started.run.id, replacement), true);
    assert.equal(lifecycle.getController(started.run.id), replacement);
    assert.equal(registry.get(started.run.id).state, "completed");
  });

  it("returns undefined for unknown runs", () => {
    const { lifecycle } = setup();
    assert.equal(lifecycle.getController("bg-nope"), undefined);
  });
});

describe("recordOutcome: completed", () => {
  it("emits one completed event and one follow-up message with the exact shapes", () => {
    const { lifecycle, sink, registry, clockState } = setup({ now: 7_500 });
    const started = startRun(lifecycle);
    const results = [makeResult({ messages: [assistantMessage("hello")] })];

    const finished = lifecycle.recordOutcome(started.run.id, { state: "completed", results });
    const payload = {
      runId: "bg-1",
      mode: "single",
      agentScope: "user",
      projectAgentsDir: null,
      results,
    };

    assert.equal(finished, registry.get("bg-1"));
    assert.equal(finished.state, "completed");
    assert.equal(finished.finishedAt, 7_500);
    assert.deepEqual(finished.results, results);
    assert.equal(clockState.calls, 1);

    assert.equal(sink.calls.length, 2);
    assert.deepEqual(sink.calls[0], {
      type: "emit",
      eventName: "subagent:completed",
      payload,
    });
    const message = sink.calls[1];
    assert.equal(message.type, "message");
    assert.equal(message.message.customType, "subagent.background");
    assert.equal(message.message.display, true);
    assert.equal(message.message.content, "Background subagent bg-1 (scout) completed:\n\nhello");
    assert.deepEqual(message.message.details, payload);
    assert.deepEqual(message.options, FOLLOW_UP_OPTIONS);
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
  });

  it("prefixes the follow-up content with the header and a blank line, then the summary body", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    const results = [makeResult({ messages: [assistantMessage("the body")] })];
    lifecycle.recordOutcome(started.run.id, { state: "completed", results });
    const finished = registry.get("bg-1");
    const content = messageCalls(sink)[0].message.content;
    const header = formatBackgroundFollowUpHeader(finished);
    const body = summarizeRun(finished);

    assert.equal(header, "Background subagent bg-1 (scout) completed:");
    assert.equal(body, "the body");
    assert.equal(content, `${header}\n\n${body}`);
    assert.equal(content.startsWith("Background subagent "), true);
    const [firstLine, ...rest] = content.split("\n");
    assert.equal(firstLine, header);
    assert.match(firstLine, /:$/);
    assert.equal(rest[0], "");
    assert.equal(rest.slice(1).join("\n"), body);
  });

  it("uses the partial-failure header wording for a parallel run", () => {
    const { lifecycle, sink } = setup();
    const started = startRun(lifecycle, {
      mode: "parallel",
      agents: ["alpha", "beta"],
    });
    const results = [
      makeResult({ agent: "alpha", messages: [assistantMessage("ok")] }),
      makeFailed({ agent: "beta", errorMessage: "kaput" }),
    ];
    lifecycle.recordOutcome(started.run.id, { state: "failed", results });
    const content = messageCalls(sink)[0].message.content;
    const [header, ...rest] = content.split("\n\n");

    assert.equal(header, "Background subagent bg-1 (alpha, beta) completed with 1 failure:");
    assert.match(rest.join("\n\n"), /^Parallel: 1\/2 succeeded/);
    assert.equal(content, `${header}\n\n${rest.join("\n\n")}`);
  });

  it("counts every failure for a fully failed parallel run", () => {
    const { lifecycle, sink } = setup();
    const started = startRun(lifecycle, { mode: "parallel", agents: ["alpha", "beta"] });
    const results = [makeFailed({ agent: "alpha" }), makeFailed({ agent: "beta" })];
    lifecycle.recordOutcome(started.run.id, { state: "failed", results });
    const [header, body] = messageCalls(sink)[0].message.content.split("\n\n");

    assert.equal(header, "Background subagent bg-1 (alpha, beta) completed with 2 failures:");
    assert.match(body, /^Parallel: 0\/2 succeeded/);
  });

  it("uses the plain completed header for a fully successful parallel run", () => {
    const { lifecycle, sink } = setup();
    const started = startRun(lifecycle, { mode: "parallel", agents: ["alpha", "beta"] });
    const results = [
      makeResult({ agent: "alpha" }),
      makeResult({ agent: "beta", messages: [assistantMessage("both fine")] }),
    ];
    lifecycle.recordOutcome(started.run.id, { state: "completed", results });
    const [header, body] = messageCalls(sink)[0].message.content.split("\n\n");

    assert.equal(header, "Background subagent bg-1 (alpha, beta) completed:");
    assert.match(body, /^Parallel: 2\/2 succeeded/);
  });

  it("carries mode, scope and project agents dir into the payload", () => {
    const { lifecycle, sink } = setup();
    const started = startRun(lifecycle, {
      mode: "parallel",
      agentScope: "both",
      projectAgentsDir: "/tmp/project-agents",
      agents: ["alpha", "beta"],
    });
    const results = [
      makeResult({ agent: "alpha", messages: [assistantMessage("ok")] }),
      makeFailed({ agent: "beta" }),
    ];
    const finished = lifecycle.recordOutcome(started.run.id, { state: "completed", results });
    assert.equal(finished.state, "failed");
    const payload = emitCalls(sink)[0].payload;
    assert.equal(payload.runId, "bg-1");
    assert.equal(payload.mode, "parallel");
    assert.equal(payload.agentScope, "both");
    assert.equal(payload.projectAgentsDir, "/tmp/project-agents");
    assert.deepEqual(payload.results, results);
    assert.deepEqual(messageCalls(sink)[0].message.details, payload);
  });

  it("completes and announces once with an empty result list", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    const finished = lifecycle.recordOutcome(started.run.id, { state: "completed", results: [] });
    assert.equal(finished.state, "completed");
    assert.deepEqual(registry.get("bg-1").results, []);
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
    assert.equal(
      messageCalls(sink)[0].message.content,
      "Background subagent bg-1 (scout) completed:\n\n(no output)",
    );
  });

  it("passes unicode result output through the payload untouched", () => {
    const { lifecycle, sink } = setup();
    const started = startRun(lifecycle);
    const text = "héllo \u{1F680} \u4e16\u754c";
    const results = [makeResult({ messages: [assistantMessage(text)] })];
    lifecycle.recordOutcome(started.run.id, { state: "completed", results });
    assert.equal(
      messageCalls(sink)[0].message.content,
      `Background subagent bg-1 (scout) completed:\n\n${text}`,
    );
    assert.equal(emitCalls(sink)[0].payload.results[0].messages[0].content[0].text, text);
  });
});

describe("recordOutcome: failed", () => {
  it("records a failed state from failing results and announces once", () => {
    const { lifecycle, sink, registry } = setup({ now: 9_000 });
    const started = startRun(lifecycle);
    const results = [makeFailed({ stopReason: "error" })];

    const finished = lifecycle.recordOutcome(started.run.id, { state: "failed", results });
    const stored = registry.get("bg-1");
    assert.equal(finished, stored);
    assert.equal(stored.state, "failed");
    assert.equal(stored.finishedAt, 9_000);
    assert.deepEqual(stored.results, results);

    const emits = emitCalls(sink);
    const messages = messageCalls(sink);
    assert.equal(emits.length, 1);
    assert.equal(messages.length, 1);
    assert.equal(emits[0].eventName, "subagent:completed");
    assert.deepEqual(emits[0].payload.results, results);
    assert.equal(
      messages[0].message.content,
      "Background subagent bg-1 (scout) failed:\n\nAgent error: boom",
    );
    assert.deepEqual(messages[0].message.details, emits[0].payload);
    assert.deepEqual(messages[0].options, FOLLOW_UP_OPTIONS);
  });
});

describe("recordOutcome: cancelled", () => {
  it("records cancelled, stamps the clock and announces once", () => {
    const { lifecycle, sink, registry } = setup({ now: 3_300 });
    const started = startRun(lifecycle);
    const finished = lifecycle.recordOutcome(started.run.id, { state: "cancelled" });
    const stored = registry.get("bg-1");
    assert.equal(finished, stored);
    assert.equal(stored.state, "cancelled");
    assert.equal(stored.finishedAt, 3_300);
    assert.deepEqual(stored.results, []);
    assert.equal(lifecycle.getController("bg-1"), undefined);

    const emits = emitCalls(sink);
    const messages = messageCalls(sink);
    assert.equal(emits.length, 1);
    assert.equal(messages.length, 1);
    assert.deepEqual(emits[0].payload, {
      runId: "bg-1",
      mode: "single",
      agentScope: "user",
      projectAgentsDir: null,
      results: [],
    });
    assert.equal(
      messages[0].message.content,
      "Background subagent bg-1 (scout) cancelled:\n\nCancelled bg-1",
    );
    assert.equal(messages[0].message.display, true);
    assert.equal(messages[0].message.customType, "subagent.background");
    assert.deepEqual(messages[0].message.details, emits[0].payload);
    assert.deepEqual(messages[0].options, FOLLOW_UP_OPTIONS);
  });
});

describe("recordOutcome: exactly once", () => {
  it("ignores a second outcome after completion and announces nothing more", () => {
    const { lifecycle, sink, registry, clockState } = setup({ now: 1_000 });
    const started = startRun(lifecycle);
    const results = [makeResult({ messages: [assistantMessage("first")] })];
    lifecycle.recordOutcome(started.run.id, { state: "completed", results });
    clockState.now = 2_000;

    assert.equal(
      lifecycle.recordOutcome(started.run.id, { state: "failed", results: [makeFailed()] }),
      undefined,
    );
    assert.equal(lifecycle.recordOutcome(started.run.id, { state: "cancelled" }), undefined);
    const stored = registry.get("bg-1");
    assert.equal(stored.state, "completed");
    assert.equal(stored.finishedAt, 1_000);
    assert.deepEqual(stored.results, results);
    assert.equal(clockState.calls, 1);
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
    assert.equal(sink.calls.length, 2);
  });

  it("ignores any outcome after cancellation", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    lifecycle.recordOutcome(started.run.id, { state: "cancelled" });
    assert.equal(
      lifecycle.recordOutcome(started.run.id, { state: "completed", results: [makeResult()] }),
      undefined,
    );
    assert.equal(registry.get("bg-1").state, "cancelled");
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
  });

  it("ignores unknown run ids without reading the clock or announcing", () => {
    const { lifecycle, sink, clockState } = setup();
    assert.equal(lifecycle.recordOutcome("bg-404", { state: "completed", results: [makeResult()] }), undefined);
    assert.equal(lifecycle.recordOutcome("bg-404", { state: "cancelled" }), undefined);
    assert.equal(clockState.calls, 0);
    assert.equal(sink.calls.length, 0);
  });
});

describe("requestCancel", () => {
  it("aborts the controller without recording a terminal state or announcing", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);

    assert.equal(lifecycle.requestCancel("bg-1"), true);
    assert.equal(started.controller.signal.aborted, true);
    const stored = registry.get("bg-1");
    assert.equal(stored.state, "running");
    assert.equal(stored.finishedAt, undefined);
    assert.equal(lifecycle.getController("bg-1"), started.controller);
    assert.equal(sink.calls.length, 0);
  });

  it("a later completed outcome still wins the cancel race and announces once", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    const results = [makeResult({ messages: [assistantMessage("finished anyway")] })];
    lifecycle.requestCancel("bg-1");

    const finished = lifecycle.recordOutcome(started.run.id, { state: "completed", results });
    assert.equal(finished.state, "completed");
    assert.deepEqual(registry.get("bg-1").results, results);
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
    assert.equal(
      messageCalls(sink)[0].message.content,
      "Background subagent bg-1 (scout) completed:\n\nfinished anyway",
    );
  });

  it("a later failed outcome wins the cancel race", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    lifecycle.requestCancel("bg-1");
    const finished = lifecycle.recordOutcome(started.run.id, {
      state: "failed",
      results: [makeFailed()],
    });
    assert.equal(finished.state, "failed");
    assert.equal(registry.get("bg-1").results.length, 1);
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
  });

  it("an abort with no results records cancelled exactly once", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    lifecycle.requestCancel("bg-1");
    const finished = lifecycle.recordOutcome(started.run.id, { state: "cancelled" });
    assert.equal(finished.state, "cancelled");
    assert.equal(registry.get("bg-1").state, "cancelled");
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
    assert.equal(lifecycle.requestCancel("bg-1"), false);
    assert.equal(lifecycle.recordOutcome(started.run.id, { state: "cancelled" }), undefined);
    assert.equal(emitCalls(sink).length, 1);
  });

  it("returns false for unknown and already finished runs", () => {
    const { lifecycle } = setup();
    assert.equal(lifecycle.requestCancel("bg-404"), false);

    const completed = startRun(lifecycle);
    lifecycle.recordOutcome(completed.run.id, { state: "completed", results: [makeResult()] });
    assert.equal(lifecycle.requestCancel(completed.run.id), false);

    const cancelled = startRun(lifecycle);
    lifecycle.recordOutcome(cancelled.run.id, { state: "cancelled" });
    assert.equal(lifecycle.requestCancel(cancelled.run.id), false);
  });

  it("returns false for a running run with no controller", () => {
    const { lifecycle, registry, sink } = setup();
    const started = registry.start(startInput());
    assert.equal(started.ok, true);
    assert.equal(lifecycle.getController(started.run.id), undefined);
    assert.equal(lifecycle.requestCancel(started.run.id), false);
    assert.equal(registry.get(started.run.id).state, "running");
    assert.equal(sink.calls.length, 0);
  });

  it("aborts a controller attached later through registerController", () => {
    const { lifecycle, registry } = setup();
    const started = registry.start(startInput());
    assert.equal(started.ok, true);
    const controller = new AbortController();
    assert.equal(lifecycle.registerController(started.run.id, controller), true);
    assert.equal(lifecycle.requestCancel(started.run.id), true);
    assert.equal(controller.signal.aborted, true);
    assert.equal(registry.get(started.run.id).state, "running");
  });
});

describe("waitForRun", () => {
  it("resolves immediately for an unknown run", async () => {
    const { lifecycle } = setup();
    const handle = lifecycle.waitForRun("bg-404");
    await handle.promise;
    handle.dispose();
  });

  it("resolves immediately for an already finished run", async () => {
    const { lifecycle } = setup();
    const started = startRun(lifecycle);
    lifecycle.recordOutcome(started.run.id, { state: "completed", results: [makeResult()] });
    const handle = lifecycle.waitForRun(started.run.id);
    await handle.promise;
    handle.dispose();
    handle.dispose();
  });

  it("stays pending while the run is running and resolves when it finishes", async () => {
    const { lifecycle } = setup();
    const started = startRun(lifecycle);
    const handle = lifecycle.waitForRun(started.run.id);
    let resolved = false;
    handle.promise.then(() => {
      resolved = true;
    });
    await flush();
    assert.equal(resolved, false);

    lifecycle.recordOutcome(started.run.id, { state: "completed", results: [makeResult()] });
    await handle.promise;
    await flush();
    assert.equal(resolved, true);
    handle.dispose();
  });

  it("resolves when the run is cancelled", async () => {
    const { lifecycle, registry } = setup();
    const started = startRun(lifecycle);
    const handle = lifecycle.waitForRun(started.run.id);
    lifecycle.requestCancel(started.run.id);
    lifecycle.recordOutcome(started.run.id, { state: "cancelled" });
    await handle.promise;
    assert.equal(registry.get("bg-1").state, "cancelled");
  });

  it("dispose removes only its own registration so a concurrent waiter still resolves", async () => {
    const { lifecycle } = setup();
    const started = startRun(lifecycle);
    const first = lifecycle.waitForRun(started.run.id);
    const second = lifecycle.waitForRun(started.run.id);
    let firstResolved = false;
    let secondResolved = false;
    first.promise.then(() => {
      firstResolved = true;
    });
    second.promise.then(() => {
      secondResolved = true;
    });

    first.dispose();
    await flush();
    assert.equal(firstResolved, false);

    lifecycle.recordOutcome(started.run.id, { state: "completed", results: [makeResult()] });
    await second.promise;
    await flush();
    assert.equal(secondResolved, true);
    assert.equal(firstResolved, false, "a disposed waiter must stay unresolved");
    first.dispose();
  });

  it("dispose after resolve is harmless and idempotent", async () => {
    const { lifecycle } = setup();
    const started = startRun(lifecycle);
    const first = lifecycle.waitForRun(started.run.id);
    const second = lifecycle.waitForRun(started.run.id);
    lifecycle.recordOutcome(started.run.id, { state: "completed", results: [makeResult()] });
    await first.promise;
    await second.promise;

    first.dispose();
    first.dispose();
    second.dispose();
    assert.equal(lifecycle.waitForRun(started.run.id).promise instanceof Promise, true);
  });
});

describe("follow-up delivery with waiters", () => {
  it("emits the completed event but sends no follow-up when a waiter is attached", async () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    const wait = lifecycle.waitForRun(started.run.id);
    let resolved = false;
    wait.promise.then(() => {
      resolved = true;
    });
    const results = [makeResult({ messages: [assistantMessage("waited output")] })];

    const finished = lifecycle.recordOutcome(started.run.id, { state: "completed", results });
    assert.equal(finished.state, "completed");
    assert.equal(registry.get("bg-1").state, "completed");

    await wait.promise;
    await flush();
    assert.equal(resolved, true, "the attached waiter must resolve");
    assert.equal(emitCalls(sink).length, 1, "the event is still emitted");
    assert.equal(emitCalls(sink)[0].eventName, "subagent:completed");
    assert.deepEqual(emitCalls(sink)[0].payload.results, results);
    assert.equal(messageCalls(sink).length, 0, "no duplicate follow-up is sent");
  });

  it("suppresses the follow-up for a cancelled run when a waiter is attached", async () => {
    const { lifecycle, sink } = setup();
    const started = startRun(lifecycle);
    const wait = lifecycle.waitForRun(started.run.id);

    lifecycle.recordOutcome(started.run.id, { state: "cancelled" });
    await wait.promise;
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 0);
  });

  it("sends the follow-up when there is no waiter", async () => {
    const { lifecycle, sink } = setup();
    const started = startRun(lifecycle);
    const results = [makeResult({ messages: [assistantMessage("unattended")] })];
    lifecycle.recordOutcome(started.run.id, { state: "completed", results });
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
    assert.equal(
      messageCalls(sink)[0].message.content,
      "Background subagent bg-1 (scout) completed:\n\nunattended",
    );
    assert.deepEqual(messageCalls(sink)[0].options, FOLLOW_UP_OPTIONS);
  });

  it("sends the follow-up when the waiter was disposed before completion", async () => {
    const { lifecycle, sink } = setup();
    const started = startRun(lifecycle);
    const wait = lifecycle.waitForRun(started.run.id);
    let resolved = false;
    wait.promise.then(() => {
      resolved = true;
    });
    wait.dispose();

    const results = [makeResult({ messages: [assistantMessage("after timeout")] })];
    lifecycle.recordOutcome(started.run.id, { state: "completed", results });
    await flush();

    assert.equal(resolved, false, "a disposed waiter stays unresolved");
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
    assert.equal(
      messageCalls(sink)[0].message.content,
      "Background subagent bg-1 (scout) completed:\n\nafter timeout",
    );
  });

  it("suppresses delivery only for the run with a waiter when two runs complete", async () => {
    const { lifecycle, sink } = setup();
    const first = startRun(lifecycle);
    const second = startRun(lifecycle, { agents: ["beta"] });
    const wait = lifecycle.waitForRun(first.run.id);

    lifecycle.recordOutcome(first.run.id, {
      state: "completed",
      results: [makeResult({ messages: [assistantMessage("first")] })],
    });
    lifecycle.recordOutcome(second.run.id, {
      state: "completed",
      results: [makeResult({ agent: "beta", messages: [assistantMessage("second")] })],
    });
    await wait.promise;
    await flush();

    assert.equal(emitCalls(sink).length, 2);
    assert.deepEqual(
      emitCalls(sink).map((call) => call.payload.runId),
      ["bg-1", "bg-2"],
    );
    assert.equal(messageCalls(sink).length, 1);
    assert.equal(
      messageCalls(sink)[0].message.content,
      "Background subagent bg-2 (beta) completed:\n\nsecond",
    );
  });
});

describe("notifyWaiters", () => {
  it("resolves and clears every waiter without finishing the run", async () => {
    const { lifecycle, registry, sink } = setup();
    const started = startRun(lifecycle);
    const first = lifecycle.waitForRun(started.run.id);
    const second = lifecycle.waitForRun(started.run.id);
    lifecycle.notifyWaiters(started.run.id);
    await first.promise;
    await second.promise;
    assert.equal(registry.get("bg-1").state, "running");
    assert.equal(sink.calls.length, 0);

    const third = lifecycle.waitForRun(started.run.id);
    let thirdResolved = false;
    third.promise.then(() => {
      thirdResolved = true;
    });
    await flush();
    assert.equal(thirdResolved, false, "notifyWaiters must clear the registry of waiters");
  });

  it("is a harmless no-op for an unknown run", () => {
    const { lifecycle } = setup();
    lifecycle.notifyWaiters("bg-404");
  });
});

describe("announce", () => {
  it("is a no-op for a running run", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    lifecycle.announce(registry.get(started.run.id));
    assert.equal(sink.calls.length, 0);

    lifecycle.recordOutcome(started.run.id, { state: "completed", results: [makeResult()] });
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
  });

  it("emits at most once for a finished run", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    const results = [makeResult({ messages: [assistantMessage("standalone")] })];
    registry.complete(started.run.id, results, 2_000);
    const finished = registry.get("bg-1");

    lifecycle.announce(finished);
    lifecycle.announce(finished);
    lifecycle.announce(registry.get("bg-1"));

    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
    assert.equal(
      messageCalls(sink)[0].message.content,
      "Background subagent bg-1 (scout) completed:\n\nstandalone",
    );
    assert.deepEqual(messageCalls(sink)[0].message.details, emitCalls(sink)[0].payload);
    assert.equal(sink.calls[0].type, "emit");
    assert.equal(sink.calls[1].type, "message");
  });

  it("does not announce a second time after recordOutcome already announced", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    lifecycle.recordOutcome(started.run.id, { state: "completed", results: [makeResult()] });
    lifecycle.announce(registry.get("bg-1"));
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 1);
  });

  it("announce(run) with the default still sends the follow-up", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    const results = [makeResult({ messages: [assistantMessage("default send")] })];
    registry.complete(started.run.id, results, 2_000);
    lifecycle.announce(registry.get("bg-1"));

    assert.equal(sink.calls.length, 2);
    assert.equal(sink.calls[0].type, "emit");
    assert.equal(sink.calls[1].type, "message");
    assert.equal(
      sink.calls[1].message.content,
      "Background subagent bg-1 (scout) completed:\n\ndefault send",
    );
    assert.deepEqual(sink.calls[1].options, FOLLOW_UP_OPTIONS);
  });

  it("announce(run, false) emits the event and skips only sendMessage", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    const results = [makeResult({ messages: [assistantMessage("silent")] })];
    registry.complete(started.run.id, results, 2_000);

    lifecycle.announce(registry.get("bg-1"), false);
    assert.equal(sink.calls.length, 1);
    assert.deepEqual(sink.calls[0], {
      type: "emit",
      eventName: "subagent:completed",
      payload: {
        runId: "bg-1",
        mode: "single",
        agentScope: "user",
        projectAgentsDir: null,
        results,
      },
    });
    assert.equal(messageCalls(sink).length, 0);

    lifecycle.announce(registry.get("bg-1"));
    assert.equal(emitCalls(sink).length, 1);
    assert.equal(messageCalls(sink).length, 0, "a later default announce must not bypass once-only delivery");
  });

  it("is suppressed after shutdown", () => {
    const { lifecycle, sink, registry } = setup();
    const started = startRun(lifecycle);
    registry.complete(started.run.id, [makeResult()], 2_000);
    lifecycle.shutdown();
    lifecycle.announce(registry.get("bg-1"));
    assert.equal(sink.calls.length, 0);
  });
});

describe("shutdown", () => {
  it("aborts every active run, records them cancelled and resolves their waiters", async () => {
    const { lifecycle, registry, sink, clockState } = setup({ now: 8_000 });
    const first = startRun(lifecycle, { startedAt: 1_000 });
    const second = startRun(lifecycle, { startedAt: 2_000, agents: ["beta"] });
    const firstWait = lifecycle.waitForRun(first.run.id);
    const secondWait = lifecycle.waitForRun(second.run.id);

    lifecycle.shutdown();

    assert.equal(first.controller.signal.aborted, true);
    assert.equal(second.controller.signal.aborted, true);
    for (const id of [first.run.id, second.run.id]) {
      const run = registry.get(id);
      assert.equal(run.state, "cancelled");
      assert.equal(run.finishedAt, 8_000);
      assert.deepEqual(run.results, []);
    }
    assert.equal(registry.activeRuns().length, 0);
    await firstWait.promise;
    await secondWait.promise;
    assert.equal(sink.calls.length, 0, "shutdown must not announce anything");
  });

  it("suppresses announcements afterwards, including for later outcomes", () => {
    const { lifecycle, registry, sink } = setup();
    const before = startRun(lifecycle);
    lifecycle.recordOutcome(before.run.id, { state: "completed", results: [makeResult()] });
    assert.equal(sink.calls.length, 2);

    const active = startRun(lifecycle);
    lifecycle.shutdown();
    assert.equal(sink.calls.length, 2);

    const later = startRun(lifecycle);
    const finished = lifecycle.recordOutcome(later.run.id, {
      state: "completed",
      results: [makeResult({ messages: [assistantMessage("after shutdown")] })],
    });
    assert.equal(finished.state, "completed");
    assert.equal(registry.get(later.run.id).state, "completed");
    assert.equal(sink.calls.length, 2);
    assert.equal(registry.get(active.run.id).state, "cancelled");
    assert.equal(lifecycle.getController(active.run.id), undefined);
  });

  it("clears controllers and waiters", async () => {
    const { lifecycle } = setup();
    const started = startRun(lifecycle);
    const handle = lifecycle.waitForRun(started.run.id);
    lifecycle.shutdown();
    assert.equal(lifecycle.getController(started.run.id), undefined);
    await handle.promise;

    const immediate = lifecycle.waitForRun(started.run.id);
    await immediate.promise;
    immediate.dispose();
    lifecycle.notifyWaiters(started.run.id);
  });

  it("ignores later recordOutcome calls on runs it already cancelled", () => {
    const { lifecycle, registry, sink } = setup();
    const started = startRun(lifecycle);
    lifecycle.shutdown();
    assert.equal(
      lifecycle.recordOutcome(started.run.id, { state: "completed", results: [makeResult()] }),
      undefined,
    );
    assert.equal(
      lifecycle.recordOutcome(started.run.id, { state: "cancelled" }),
      undefined,
    );
    const stored = registry.get(started.run.id);
    assert.equal(stored.state, "cancelled");
    assert.deepEqual(stored.results, []);
    assert.equal(sink.calls.length, 0);
  });

  it("is idempotent and safe with no active runs", () => {
    const { lifecycle, registry } = setup();
    lifecycle.shutdown();
    lifecycle.shutdown();
    assert.equal(registry.activeRuns().length, 0);

    const started = startRun(lifecycle);
    lifecycle.shutdown();
    lifecycle.shutdown();
    assert.equal(registry.get(started.run.id).state, "cancelled");
    assert.equal(started.controller.signal.aborted, true);
  });
});
