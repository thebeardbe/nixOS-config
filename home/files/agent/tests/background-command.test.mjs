// Tests for extensions/subagent/background-command.ts.
//
// The /subagents command is registered on a fake pi API and invoked through its
// handler with a real registry and a fake notification context.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(path.join("extensions", "subagent", "background-command.ts"));
const load = (relative) => import(pathToFileURL(path.join(AGENT_ROOT, relative)).href);

const { BackgroundRunRegistry } = await load(
  path.join("extensions", "subagent", "background-registry.ts"),
);
const { registerSubagentsCommand } = await load(
  path.join("extensions", "subagent", "background-command.ts"),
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

function startRun(registry, overrides = {}) {
  const started = registry.start({
    mode: "single",
    agentScope: "user",
    projectAgentsDir: null,
    agents: ["scout"],
    startedAt: Date.now() - 5_000,
    ...overrides,
  });
  assert.equal(started.ok, true, "expected run to start");
  return started.run;
}

function makeFakePi() {
  const registered = [];
  const commands = new Map();
  return {
    registered,
    commands,
    registerCommand(name, definition) {
      registered.push({ name, definition });
      commands.set(name, definition);
    },
  };
}

function makeCtx() {
  const notifications = [];
  return {
    notifications,
    ctx: {
      ui: {
        notify(text, level) {
          notifications.push({ text, level });
        },
      },
    },
  };
}

async function setup(progress) {
  const registry = new BackgroundRunRegistry();
  const pi = makeFakePi();
  registerSubagentsCommand(pi, registry, progress);
  assert.equal(pi.registered.length, 1);
  const definition = pi.registered[0].definition;
  return { registry, pi, definition };
}

describe("/subagents command registration", () => {
  it("registers the subagents command with a description and handler", async () => {
    const { pi } = await setup();
    assert.deepEqual(
      pi.registered.map((entry) => entry.name),
      ["subagents"],
    );
    const definition = pi.commands.get("subagents");
    assert.equal(typeof definition.handler, "function");
    assert.equal(typeof definition.description, "string");
    assert.match(definition.description, /background subagent/i);
  });
});

describe("/subagents with no arguments", () => {
  it("lists an empty registry with a zero summary", async () => {
    const { definition } = await setup();
    const { ctx, notifications } = makeCtx();

    await definition.handler("", ctx);
    assert.deepEqual(notifications, [
      { text: "No background runs.\nSummary: 0 running, 0 finished.", level: "info" },
    ]);
  });

  it("treats whitespace-only arguments as no arguments", async () => {
    const { definition } = await setup();
    const { ctx, notifications } = makeCtx();

    await definition.handler("   ", ctx);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].text, "No background runs.\nSummary: 0 running, 0 finished.");
    assert.equal(notifications[0].level, "info");
  });

  it("lists runs with ids, state, agents and a summary line", async () => {
    const { registry, definition } = await setup();
    const running = startRun(registry, {
      mode: "parallel",
      agents: ["alpha", "beta"],
      startedAt: Date.now() - 2_000,
    });
    const finished = startRun(registry, { agents: ["scout"], startedAt: Date.now() - 5_000 });
    registry.complete(finished.id, [makeResult()], Date.now() - 1_000);
    const { ctx, notifications } = makeCtx();

    await definition.handler("", ctx);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].level, "info");
    const lines = notifications[0].text.split("\n");
    assert.equal(lines.length, 3);
    assert.match(
      lines[0],
      new RegExp(
        `^${running.id} \\| parallel \\| running \\| agents: alpha, beta \\| elapsed: \\d+s$`,
      ),
    );
    assert.match(
      lines[1],
      new RegExp(
        `^${finished.id} \\| single \\| completed \\| agent: scout \\| elapsed: \\d+s \\| failed: 0$`,
      ),
    );
    assert.equal(lines[2], "Summary: 1 running, 1 finished.");
  });

  it("counts cancelled and failed runs as finished", async () => {
    const { registry, definition } = await setup();
    const cancelled = startRun(registry, { startedAt: Date.now() - 3_000 });
    registry.cancel(cancelled.id, Date.now() - 1_000);
    const failed = startRun(registry, { agents: ["scout"], startedAt: Date.now() - 2_000 });
    registry.complete(
      failed.id,
      [makeResult({ exitCode: 1, stderr: "boom", errorMessage: "boom" })],
      Date.now() - 1_000,
    );
    const { ctx, notifications } = makeCtx();

    await definition.handler("", ctx);
    const lines = notifications[0].text.split("\n");
    assert.match(lines[0], new RegExp(`^${failed.id} \\| single \\| failed \\| agent: scout`));
    assert.match(lines[1], new RegExp(`^${cancelled.id} \\| single \\| cancelled \\| agent: scout`));
    assert.equal(lines[2], "Summary: 0 running, 2 finished.");
  });
});

describe("/subagents with a run id", () => {
  it("prints the run summary text for a known run id", async () => {
    const { registry, definition } = await setup();
    const run = startRun(registry, { startedAt: Date.now() - 1_000 });
    registry.complete(
      run.id,
      [makeResult({ messages: [assistantMessage("the final summary")] })],
      Date.now(),
    );
    const { ctx, notifications } = makeCtx();

    await definition.handler(" bg-1 ", ctx);
    assert.deepEqual(notifications, [{ text: "the final summary", level: "info" }]);
  });

  it("prints the parallel summary for a known parallel run id", async () => {
    const { registry, definition } = await setup();
    const run = startRun(registry, {
      mode: "parallel",
      agents: ["alpha", "beta"],
      startedAt: Date.now() - 1_000,
    });
    registry.complete(
      run.id,
      [
        makeResult({ agent: "alpha", messages: [assistantMessage("ok")] }),
        makeResult({
          agent: "beta",
          exitCode: 1,
          messages: [],
          stderr: "nope",
          errorMessage: "nope",
        }),
      ],
      Date.now(),
    );
    const { ctx, notifications } = makeCtx();

    await definition.handler(run.id, ctx);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0].text, /^Parallel: 1\/2 succeeded/);
    assert.match(notifications[0].text, /### \[beta\] failed/);
    assert.equal(notifications[0].level, "info");
  });

  it("prints the still-running line for a running run id", async () => {
    const { registry, definition } = await setup();
    const run = startRun(registry, { startedAt: Date.now() - 1_000 });
    const { ctx, notifications } = makeCtx();

    await definition.handler(` ${run.id} `, ctx);
    assert.deepEqual(notifications, [
      { text: `Run ${run.id} still running (single).`, level: "info" },
    ]);
  });

  it("prints the still-running line with the parallel mode for a running parallel run id", async () => {
    const { registry, definition } = await setup();
    const run = startRun(registry, {
      mode: "parallel",
      agents: ["alpha", "beta"],
      startedAt: Date.now() - 1_000,
    });
    const { ctx, notifications } = makeCtx();

    await definition.handler(run.id, ctx);
    assert.deepEqual(notifications, [
      { text: `Run ${run.id} still running (parallel).`, level: "info" },
    ]);
  });

  it("prints an unknown-id warning listing the known ids", async () => {
    const { registry, definition } = await setup();
    const finished = startRun(registry, { startedAt: Date.now() - 4_000 });
    registry.complete(finished.id, [makeResult()], Date.now() - 2_000);
    const running = startRun(registry, { startedAt: Date.now() - 1_000 });
    const { ctx, notifications } = makeCtx();

    await definition.handler("bg-404", ctx);
    assert.deepEqual(notifications, [
      {
        text: `Unknown run id: bg-404. Known ids: ${running.id}, ${finished.id}`,
        level: "warning",
      },
    ]);
  });

  it("says none when an unknown id is requested from an empty registry", async () => {
    const { definition } = await setup();
    const { ctx, notifications } = makeCtx();

    await definition.handler("bg-404", ctx);
    assert.deepEqual(notifications, [
      { text: "Unknown run id: bg-404. Known ids: none", level: "warning" },
    ]);
  });
});


describe("/subagents activity and herdr output", () => {
  function fakeProgress(getActivity) {
    return { activityOf: (runId) => getActivity(runId) };
  }

  it("includes the current activity on running rows of the list", async () => {
    let activity = "bash: sleep 1";
    const { registry, definition } = await setup(fakeProgress(() => activity));
    const active = startRun(registry, { agents: ["scout"], startedAt: Date.now() - 2_000 });
    const finished = startRun(registry, { agents: ["other"], startedAt: Date.now() - 5_000 });
    registry.complete(finished.id, [makeResult()], Date.now() - 1_000);

    const { ctx, notifications } = makeCtx();
    await definition.handler("", ctx);
    const lines = notifications[0].text.split("\n");
    assert.match(
      lines[0],
      new RegExp(`^${active.id} \\| single \\| running \\| agent: scout \\| elapsed: \\d+s \\| bash: sleep 1$`),
    );
    assert.doesNotMatch(lines[1], /bash: sleep 1/);
    activity = undefined;
    const second = makeCtx();
    await definition.handler("", second.ctx);
    assert.match(second.notifications[0].text.split("\n")[0], /\| elapsed: \d+s$/);
  });

  it("includes the activity in the still-running line for a run id", async () => {
    const { registry, definition } = await setup(fakeProgress(() => "bash: sleep 1"));
    const run = startRun(registry, { startedAt: Date.now() - 1_000 });
    const { ctx, notifications } = makeCtx();

    await definition.handler(run.id, ctx);
    assert.deepEqual(notifications, [
      {
        text: `Run ${run.id} still running (single). Activity: bash: sleep 1`,
        level: "info",
      },
    ]);
  });

  it("omits the activity suffix when no activity is known", async () => {
    const { registry, definition } = await setup(fakeProgress(() => undefined));
    const run = startRun(registry, { startedAt: Date.now() - 1_000 });
    const { ctx, notifications } = makeCtx();

    await definition.handler(run.id, ctx);
    assert.deepEqual(notifications, [
      { text: `Run ${run.id} still running (single).`, level: "info" },
    ]);
  });

  it("appends the herdr hint to listing rows and both run-id outputs", async () => {
    const { registry, definition } = await setup(fakeProgress(() => "bash: sleep 1"));
    const running = startRun(registry, { startedAt: Date.now() - 1_000 });
    registry.setHerdrAddress(running.id, "t37");
    const finished = startRun(registry, { startedAt: Date.now() - 2_000 });
    registry.setHerdrAddress(finished.id, "t38");
    registry.complete(finished.id, [makeResult({ messages: [assistantMessage("summary text")] })], Date.now());

    const list = makeCtx();
    await definition.handler("", list.ctx);
    const lines = list.notifications[0].text.split("\n");
    assert.match(lines[0], /\| bash: sleep 1 \| herdr: t37 \(hc attach t37\)$/);
    assert.match(lines[1], /\| herdr: t38 \(hc attach t38\)$/);

    const one = makeCtx();
    await definition.handler(running.id, one.ctx);
    assert.deepEqual(one.notifications, [
      {
        text: `Run ${running.id} still running (single). Activity: bash: sleep 1 | herdr: t37 (hc attach t37)`,
        level: "info",
      },
    ]);

    const done = makeCtx();
    await definition.handler(finished.id, done.ctx);
    assert.deepEqual(done.notifications, [
      { text: "summary text | herdr: t38 (hc attach t38)", level: "info" },
    ]);
  });

  it("routes watch to the watch handler and renders non-TUI transcripts", async () => {
    let customCalls = 0;
    const entries = [
      { kind: "state", text: "started" },
      { kind: "tool_start", text: "bash: sleep 1" },
    ];
    const progress = {
      activityOf: () => "bash: sleep 1",
      getTracker: () => ({ currentActivity: "bash: sleep 1", entries }),
    };
    const { registry, definition } = await setup(progress);
    const run = startRun(registry, { startedAt: Date.now() });
    const { ctx, notifications } = makeCtx();
    ctx.mode = "print";
    ctx.ui.custom = () => {
      customCalls += 1;
      throw new Error("custom must not be called outside TUI");
    };

    await definition.handler(`watch ${run.id}`, ctx);
    assert.equal(customCalls, 0);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].level, "info");
    assert.match(notifications[0].text, /bg-1 \| scout \| running \| \d+s \| bash: sleep 1/);
    assert.match(notifications[0].text, /bash: sleep 1/);
    assert.match(notifications[0].text, /started/);
  });

  it("reports no runs and unknown ids for the watch subcommand", async () => {
    const { registry, definition } = await setup(fakeProgress(() => undefined));
    const empty = makeCtx();
    await definition.handler("watch", empty.ctx);
    assert.deepEqual(empty.notifications, [{ text: "No background runs.", level: "info" }]);

    const run = startRun(registry, { startedAt: Date.now() - 1_000 });
    const unknown = makeCtx();
    await definition.handler("watch bg-404", unknown.ctx);
    assert.deepEqual(unknown.notifications, [
      { text: `Unknown run id: bg-404. Known ids: ${run.id}`, level: "warning" },
    ]);
  });
});
