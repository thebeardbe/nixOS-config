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
const { completeSubagentsArgs, registerSubagentsCommand } = await load(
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

const USAGE_HINT =
  "Usage: /subagents, /subagents <runId>, /subagents watch|view|show [runId], /subagents <runId> watch|view|show";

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
        text: `Unknown run id: bg-404. Known ids: ${running.id}, ${finished.id}. ${USAGE_HINT}`,
        level: "warning",
      },
    ]);
  });

  it("says none when an unknown id is requested from an empty registry", async () => {
    const { definition } = await setup();
    const { ctx, notifications } = makeCtx();

    await definition.handler("bg-404", ctx);
    assert.deepEqual(notifications, [
      { text: `Unknown run id: bg-404. Known ids: none. ${USAGE_HINT}`, level: "warning" },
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

function fakeWatchProgress(entryFor = (runId) => `transcript for ${runId}`) {
  return {
    activityOf: () => undefined,
    getTracker: (runId) => ({
      currentActivity: "bash: alias-check",
      entries: [{ kind: "assistant", text: entryFor(runId) }],
    }),
  };
}

describe("/subagents watch alias forms", () => {
  const ALIAS_CASES = [
    ["watch <runId>", "watch bg-1"],
    ["view <runId>", "view bg-1"],
    ["show <runId>", "show bg-1"],
    ["<runId> watch", "bg-1 watch"],
    ["<runId> view", "bg-1 view"],
    ["<runId> show", "bg-1 show"],
  ];

  for (const [label, args] of ALIAS_CASES) {
    it(`opens the watch view for ${label}`, async () => {
      const { registry, definition } = await setup(fakeWatchProgress());
      const target = startRun(registry, { startedAt: Date.now() - 2_000 });
      const other = startRun(registry, { startedAt: Date.now() - 1_000 });
      assert.equal(target.id, "bg-1");
      assert.equal(other.id, "bg-2");
      const { ctx, notifications } = makeCtx();

      await definition.handler(args, ctx);
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].level, "info");
      assert.match(
        notifications[0].text,
        /^bg-1 \| scout \| running \| \d+s \| bash: alias-check/,
      );
      assert.match(notifications[0].text, /transcript for bg-1/);
      assert.doesNotMatch(notifications[0].text, /transcript for bg-2/);
    });
  }

  it("accepts surrounding and repeated whitespace in an alias form", async () => {
    const { registry, definition } = await setup(fakeWatchProgress());
    startRun(registry, { startedAt: Date.now() - 2_000 });
    startRun(registry, { startedAt: Date.now() - 1_000 });
    const { ctx, notifications } = makeCtx();

    await definition.handler("\tview \n bg-1\t", ctx);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].level, "info");
    assert.match(notifications[0].text, /^bg-1 \| scout \| running \|/);
    assert.match(notifications[0].text, /transcript for bg-1/);
  });

  for (const alias of ["watch", "view", "show"]) {
    it(`${alias} with no run id selects the most recent active run`, async () => {
      const { registry, definition } = await setup(fakeWatchProgress());
      const older = startRun(registry, { startedAt: Date.now() - 5_000 });
      const newer = startRun(registry, { startedAt: Date.now() - 1_000 });
      assert.equal(older.id, "bg-1");
      assert.equal(newer.id, "bg-2");
      const { ctx, notifications } = makeCtx();

      await definition.handler(alias, ctx);
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].level, "info");
      assert.match(notifications[0].text, /^bg-2 \| scout \| running \|/);
      assert.match(notifications[0].text, /transcript for bg-2/);
      assert.doesNotMatch(notifications[0].text, /transcript for bg-1/);
    });
  }

  it("view with no run id falls back to the most recent finished run", async () => {
    const { registry, definition } = await setup(fakeWatchProgress());
    const first = startRun(registry, { startedAt: Date.now() - 9_000 });
    const second = startRun(registry, { startedAt: Date.now() - 8_000 });
    registry.complete(first.id, [makeResult()], Date.now() - 1_000);
    registry.complete(second.id, [makeResult()], Date.now() - 5_000);
    const { ctx, notifications } = makeCtx();

    await definition.handler("view", ctx);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].level, "info");
    assert.match(notifications[0].text, /^bg-1 \| scout \| completed \|/);
    assert.match(notifications[0].text, /transcript for bg-1/);
    assert.doesNotMatch(notifications[0].text, /transcript for bg-2/);
  });
});

describe("/subagents alias warnings and extra tokens", () => {
  const EXTRA_TOKEN_CASES = [
    "watch bg-1 extra",
    "view bg-1 extra",
    "show bg-1 extra",
    "bg-1 watch extra",
    "bg-1 view extra",
    "bg-1 show extra",
  ];

  for (const args of EXTRA_TOKEN_CASES) {
    it(`warns with a usage hint for extra tokens: ${args}`, async () => {
      const { registry, definition } = await setup(fakeWatchProgress());
      const run = startRun(registry, { startedAt: Date.now() - 1_000 });
      const { ctx, notifications } = makeCtx();

      await definition.handler(args, ctx);
      assert.deepEqual(notifications, [
        {
          text: `Unknown run id: ${args}. Known ids: ${run.id}. ${USAGE_HINT}`,
          level: "warning",
        },
      ]);
    });
  }

  const UNKNOWN_ACTION_CASES = [
    ["bg-1 frobnicate", "bg-1 frobnicate"],
    ["frobnicate bg-1", "frobnicate bg-1"],
    ["frobnicate", "frobnicate"],
    ["viewer bg-1", "viewer bg-1"],
  ];

  for (const [args, runId] of UNKNOWN_ACTION_CASES) {
    it(`falls through to the warning for an unknown action word: ${args}`, async () => {
      const { registry, definition } = await setup(fakeWatchProgress());
      const run = startRun(registry, { startedAt: Date.now() - 1_000 });
      const { ctx, notifications } = makeCtx();

      await definition.handler(args, ctx);
      assert.deepEqual(notifications, [
        {
          text: `Unknown run id: ${runId}. Known ids: ${run.id}. ${USAGE_HINT}`,
          level: "warning",
        },
      ]);
    });
  }
});

const COMPLETION_RUNS = [
  { id: "bg-1", state: "running", agents: ["scout"] },
  { id: "bg-10", state: "completed", agents: ["alpha", "beta"] },
  { id: "bg-2", state: "failed", agents: [] },
];

const valuesOf = (items) => (items ?? []).map((item) => item.value);

describe("completeSubagentsArgs empty prefix", () => {
  it("suggests the three actions followed by every known run id", () => {
    assert.deepEqual(valuesOf(completeSubagentsArgs("", COMPLETION_RUNS)), [
      "watch",
      "view",
      "show",
      "bg-1",
      "bg-10",
      "bg-2",
    ]);
  });

  it("suggests actions only when there are no runs", () => {
    assert.deepEqual(valuesOf(completeSubagentsArgs("", [])), ["watch", "view", "show"]);
  });

  it("treats a whitespace-only prefix as empty", () => {
    assert.deepEqual(
      valuesOf(completeSubagentsArgs("   ", COMPLETION_RUNS)),
      ["watch", "view", "show", "bg-1", "bg-10", "bg-2"],
    );
  });

  it("includes non-empty descriptions for actions and runs", () => {
    const items = completeSubagentsArgs("", COMPLETION_RUNS);
    for (const item of items) {
      assert.equal(typeof item.description, "string");
      assert.ok(item.description.length > 0, `${item.value} should have a description`);
    }
    const byValue = new Map(items.map((item) => [item.value, item]));
    assert.match(byValue.get("watch").description, /live viewer/i);
    assert.match(byValue.get("view").description, /alias/i);
    assert.match(byValue.get("show").description, /alias/i);
    assert.equal(byValue.get("bg-1").description, "running | agent: scout");
    assert.equal(byValue.get("bg-10").description, "completed | agents: alpha, beta");
    assert.equal(byValue.get("bg-2").description, "failed | agents: unknown");
  });

  it("accepts a source exposing list()", () => {
    const source = { list: () => COMPLETION_RUNS };
    assert.deepEqual(
      valuesOf(completeSubagentsArgs("", source)),
      ["watch", "view", "show", "bg-1", "bg-10", "bg-2"],
    );
  });
});

describe("completeSubagentsArgs action prefixes", () => {
  for (const [prefix, expected] of [
    ["wa", ["watch"]],
    ["vi", ["view"]],
    ["sh", ["show"]],
    ["VIEW", ["view"]],
  ]) {
    it(`filters actions for prefix ${JSON.stringify(prefix)}`, () => {
      const items = completeSubagentsArgs(prefix, COMPLETION_RUNS);
      assert.deepEqual(valuesOf(items), expected);
      assert.ok(items.every((item) => typeof item.description === "string" && item.description));
    });
  }

  it("keeps action completions when there are no runs", () => {
    assert.deepEqual(valuesOf(completeSubagentsArgs("wa", [])), ["watch"]);
  });
});

describe("completeSubagentsArgs run-id prefixes", () => {
  it("filters run ids by prefix and preserves run order", () => {
    assert.deepEqual(valuesOf(completeSubagentsArgs("bg-1", COMPLETION_RUNS)), ["bg-1", "bg-10"]);
    assert.deepEqual(valuesOf(completeSubagentsArgs("bg-10", COMPLETION_RUNS)), ["bg-10"]);
  });

  it("returns only the exact known run for a complete run id prefix", () => {
    assert.deepEqual(valuesOf(completeSubagentsArgs("bg-2", COMPLETION_RUNS)), ["bg-2"]);
  });

  it("never suggests run ids outside the supplied runs", () => {
    const subset = COMPLETION_RUNS.filter((run) => run.id !== "bg-10");
    const values = valuesOf(completeSubagentsArgs("bg-", subset));
    assert.deepEqual(values, ["bg-1", "bg-2"]);
    assert.equal(values.includes("bg-10"), false);
  });
});

describe("completeSubagentsArgs action followed by space", () => {
  for (const action of ["watch", "view", "show"]) {
    it(`${action} + space completes every run id with the action fixed as prefix`, () => {
      const items = completeSubagentsArgs(`${action} `, COMPLETION_RUNS);
      assert.deepEqual(
        valuesOf(items),
        [`${action} bg-1`, `${action} bg-10`, `${action} bg-2`],
      );
      assert.ok(items.every((item) => item.label === item.value));
      assert.match(items[0].description, /running \| agent: scout/);
    });
  }

  it("filters run ids after an action plus partial run id", () => {
    assert.deepEqual(
      valuesOf(completeSubagentsArgs("watch bg-1", COMPLETION_RUNS)),
      ["watch bg-1", "watch bg-10"],
    );
    assert.deepEqual(
      valuesOf(completeSubagentsArgs("view bg-1", COMPLETION_RUNS)),
      ["view bg-1", "view bg-10"],
    );
    assert.deepEqual(
      valuesOf(completeSubagentsArgs("show bg-2", COMPLETION_RUNS)),
      ["show bg-2"],
    );
  });

  it("tolerates repeated whitespace after an action", () => {
    assert.deepEqual(
      valuesOf(completeSubagentsArgs("watch   ", COMPLETION_RUNS)),
      ["watch bg-1", "watch bg-10", "watch bg-2"],
    );
  });

  it("returns null when an action plus space has no runs available", () => {
    assert.equal(completeSubagentsArgs("watch ", []), null);
  });
});

describe("completeSubagentsArgs run id followed by space", () => {
  for (const runId of ["bg-1", "bg-10", "bg-2"]) {
    it(`${runId} + space completes all actions with the run id fixed as prefix`, () => {
      const items = completeSubagentsArgs(`${runId} `, COMPLETION_RUNS);
      assert.deepEqual(
        valuesOf(items),
        [`${runId} watch`, `${runId} view`, `${runId} show`],
      );
      assert.ok(items.every((item) => item.label === item.value));
      assert.ok(items.every((item) => typeof item.description === "string" && item.description));
    });
  }

  it("filters actions after a run id plus partial action", () => {
    assert.deepEqual(
      valuesOf(completeSubagentsArgs("bg-1 w", COMPLETION_RUNS)),
      ["bg-1 watch"],
    );
    assert.deepEqual(
      valuesOf(completeSubagentsArgs("bg-1 v", COMPLETION_RUNS)),
      ["bg-1 view"],
    );
    assert.deepEqual(
      valuesOf(completeSubagentsArgs("bg-1 s", COMPLETION_RUNS)),
      ["bg-1 show"],
    );
  });

  it("matches an exact run id even when another run shares its prefix", () => {
    const items = completeSubagentsArgs("bg-1 ", COMPLETION_RUNS);
    assert.deepEqual(
      valuesOf(items),
      ["bg-1 watch", "bg-1 view", "bg-1 show"],
    );
  });
});

describe("completeSubagentsArgs unknown inputs", () => {
  for (const prefix of [
    "bg-404",
    "bg-404 ",
    "frobnicate",
    "frobnicate ",
    "watch bg-404",
    "bg-404 watch",
    "bg-1 frobnicate",
    "watch bg-1 extra",
    "bg-1 watch ",
  ]) {
    it(`returns null for ${JSON.stringify(prefix)}`, () => {
      assert.equal(completeSubagentsArgs(prefix, COMPLETION_RUNS), null);
    });
  }

  it("does not treat a partial run id plus space as a known run id", () => {
    assert.equal(completeSubagentsArgs("bg- ", COMPLETION_RUNS), null);
  });
});

describe("completeSubagentsArgs ordering and uniqueness", () => {
  it("is deterministic across repeated calls and preserves supplied run order", () => {
    const reordered = [COMPLETION_RUNS[2], COMPLETION_RUNS[1], COMPLETION_RUNS[0]];
    const first = completeSubagentsArgs("", reordered);
    const second = completeSubagentsArgs("", reordered);
    assert.deepEqual(first, second);
    assert.deepEqual(valuesOf(first), ["watch", "view", "show", "bg-2", "bg-10", "bg-1"]);
  });

  it("returns no duplicate completion values", () => {
    for (const prefix of ["", "b", "bg-", "watch ", "bg-1 ", "bg-1 w"]) {
      const values = valuesOf(completeSubagentsArgs(prefix, COMPLETION_RUNS));
      assert.equal(new Set(values).size, values.length, `duplicate values for prefix ${prefix}`);
    }
  });
});
