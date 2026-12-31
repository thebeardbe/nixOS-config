// Tests for extensions/subagent/background-watch.ts: run selection, non-TUI
// transcript output and the TUI overlay component/key handling.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(
  path.join("extensions", "subagent", "background-watch.ts"),
);
const load = (relative) => import(pathToFileURL(path.join(AGENT_ROOT, relative)).href);

const { BackgroundRunRegistry } = await load(
  path.join("extensions", "subagent", "background-registry.ts"),
);
const { selectWatchRun, handleWatchSubcommand } = await load(
  path.join("extensions", "subagent", "background-watch.ts"),
);

function startRun(registry, overrides = {}) {
  const started = registry.start({
    mode: "single",
    agentScope: "user",
    projectAgentsDir: null,
    agents: ["scout"],
    startedAt: 1_000,
    ...overrides,
  });
  assert.equal(started.ok, true, "expected run to start");
  return started.run;
}

function completeRun(registry, run, finishedAt) {
  const done = registry.complete(run.id, [], finishedAt);
  assert.ok(done, `expected ${run.id} to complete`);
  return done;
}

function makeProgress(initialTrackers = {}) {
  const trackers = new Map(Object.entries(initialTrackers));
  const listeners = new Map();
  return {
    setTracker(runId, tracker) {
      trackers.set(runId, tracker);
    },
    getTracker(runId) {
      return trackers.get(runId);
    },
    activityOf(runId) {
      return trackers.get(runId)?.currentActivity;
    },
    subscribe(runId, listener) {
      let pending = listeners.get(runId);
      if (!pending) {
        pending = new Set();
        listeners.set(runId, pending);
      }
      pending.add(listener);
      return () => {
        const current = listeners.get(runId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) listeners.delete(runId);
      };
    },
    emit(runId) {
      for (const listener of Array.from(listeners.get(runId) ?? [])) listener();
    },
    listenerCount(runId) {
      return listeners.get(runId)?.size ?? 0;
    },
  };
}

function makeNonTuiCtx(mode) {
  const notifications = [];
  let customCalls = 0;
  const ctx = {
    mode,
    ui: {
      notify(text, level) {
        notifications.push({ text, level });
      },
      custom() {
        customCalls += 1;
        throw new Error("ctx.ui.custom must not be called in non-TUI modes");
      },
    },
  };
  return { ctx, notifications, customCalls: () => customCalls };
}

// Mirrors pi-tui's KeybindingsManager: matches() is a prototype method that
// reads this.keysById and therefore throws if detached from its receiver.
class PrototypeKeybindings {
  constructor(bindings) {
    this.keysById = new Map(Object.entries(bindings));
    this.calls = [];
  }
  matches(data, action) {
    if (this === undefined || this === null) {
      throw new TypeError("keybindings.matches called without its receiver");
    }
    this.calls.push({ thisArg: this, data, action });
    return (this.keysById.get(action) ?? []).includes(data);
  }
}

function makeObjectMethodKeybindings(bindings) {
  return {
    keysById: new Map(Object.entries(bindings)),
    calls: [],
    matches(data, action) {
      if (this === undefined || this === null) {
        throw new TypeError("keybindings.matches called without its receiver");
      }
      this.calls.push({ thisArg: this, data, action });
      return (this.keysById.get(action) ?? []).includes(data);
    },
  };
}

function openOverlay({ registry, progress, requestedRunId, rows = 24, keybindings }) {
  const notifications = [];
  const customOptions = [];
  let factory;
  let resolveDone;
  const renderRequests = [];
  const ctx = {
    mode: "tui",
    ui: {
      notify(text, level) {
        notifications.push({ text, level });
      },
      custom(renderFactory, options) {
        factory = renderFactory;
        customOptions.push(options);
        return new Promise((resolve) => {
          resolveDone = resolve;
        });
      },
    },
  };
  const tui = {
    terminal: { rows },
    requestRender() {
      renderRequests.push(renderRequests.length + 1);
    },
  };
  const theme = {
    fg(style, text) {
      return `[${style}]${text}`;
    },
  };
  const resolvedKeybindings = keybindings ?? { matches: () => false };

  const promise = handleWatchSubcommand(requestedRunId, ctx, registry, progress);
  assert.equal(typeof factory, "function", "expected ctx.ui.custom to be called synchronously");
  let doneCalls = 0;
  let doneValue = "unset";
  const component = factory(tui, theme, resolvedKeybindings, (value) => {
    doneCalls += 1;
    doneValue = value;
    resolveDone(value);
  });
  return {
    promise,
    component,
    customOptions,
    notifications,
    renderRequests,
    doneCalls: () => doneCalls,
    doneValue: () => doneValue,
    tui,
  };
}

describe("selectWatchRun", () => {
  it("reports no runs for an empty registry", () => {
    const registry = new BackgroundRunRegistry();
    assert.deepEqual(selectWatchRun(registry), { ok: false, message: "No background runs." });
  });

  it("picks the most recent active run over newer finished runs", () => {
    const registry = new BackgroundRunRegistry();
    const older = startRun(registry, { startedAt: 100 });
    const newer = startRun(registry, { startedAt: 200 });
    const finished = startRun(registry, { startedAt: 300 });
    completeRun(registry, finished, 9_000);

    const selection = selectWatchRun(registry);
    assert.equal(selection.ok, true);
    assert.equal(selection.run.id, newer.id);
    assert.notEqual(selection.run.id, older.id);
  });

  it("falls back to the most recent finished run when none are active", () => {
    const registry = new BackgroundRunRegistry();
    const first = startRun(registry, { startedAt: 100 });
    const second = startRun(registry, { startedAt: 200 });
    const third = startRun(registry, { startedAt: 300 });
    completeRun(registry, first, 500);
    completeRun(registry, second, 900);
    completeRun(registry, third, 700);

    const selection = selectWatchRun(registry);
    assert.equal(selection.ok, true);
    assert.equal(selection.run.id, second.id);
  });

  it("returns the explicitly requested run whether active or finished", () => {
    const registry = new BackgroundRunRegistry();
    const active = startRun(registry, { startedAt: 100 });
    const finished = startRun(registry, { startedAt: 200 });
    completeRun(registry, finished, 300);

    const activeSelection = selectWatchRun(registry, active.id);
    assert.equal(activeSelection.ok, true);
    assert.equal(activeSelection.run.id, active.id);

    const finishedSelection = selectWatchRun(registry, finished.id);
    assert.equal(finishedSelection.ok, true);
    assert.equal(finishedSelection.run.id, finished.id);
  });

  it("reports an unknown requested id with the known ids", () => {
    const registry = new BackgroundRunRegistry();
    const first = startRun(registry, { startedAt: 100 });
    const second = startRun(registry, { startedAt: 200 });

    assert.deepEqual(selectWatchRun(registry, "bg-404"), {
      ok: false,
      message: `Unknown run id: bg-404. Known ids: ${second.id}, ${first.id}`,
    });
    assert.deepEqual(selectWatchRun(new BackgroundRunRegistry(), "bg-404"), {
      ok: false,
      message: "Unknown run id: bg-404. Known ids: none",
    });
  });
});

describe("handleWatchSubcommand non-TUI", () => {
  const tracker = {
    currentActivity: "bash: sleep 1",
    entries: [
      { kind: "state", text: "started" },
      { kind: "tool_start", text: "bash: sleep 1" },
      { kind: "assistant", text: "hello from scout" },
    ],
  };

  it("prints the rendered transcript through notify and never calls custom", async () => {
    for (const mode of ["print", "json", "rpc"]) {
      const registry = new BackgroundRunRegistry();
      const run = startRun(registry, { startedAt: Date.now() });
      const progress = makeProgress({ [run.id]: tracker });
      const { ctx, notifications, customCalls } = makeNonTuiCtx(mode);

      await handleWatchSubcommand(undefined, ctx, registry, progress);
      assert.equal(customCalls(), 0, `mode ${mode} must not call custom`);
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].level, "info");
      const text = notifications[0].text;
      assert.match(text, /bg-1 \| scout \| running \| \d+s \| bash: sleep 1/);
      assert.match(text, /started/);
      assert.match(text, /bash: sleep 1/);
      assert.match(text, /hello from scout/);
    }
  });

  it("falls back to notify when ui.custom is not available even in tui mode", async () => {
    const registry = new BackgroundRunRegistry();
    const run = startRun(registry, { startedAt: Date.now() });
    const progress = makeProgress({ [run.id]: tracker });
    const notifications = [];
    const ctx = {
      mode: "tui",
      ui: {
        notify(text, level) {
          notifications.push({ text, level });
        },
      },
    };
    await handleWatchSubcommand(undefined, ctx, registry, progress);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0].text, /hello from scout/);
  });

  it("reports unknown ids as warnings and empty registries as info", async () => {
    const registry = new BackgroundRunRegistry();
    const unknown = makeNonTuiCtx("print");
    await handleWatchSubcommand("bg-404", unknown.ctx, registry, makeProgress());
    assert.deepEqual(unknown.notifications, [
      { text: "Unknown run id: bg-404. Known ids: none", level: "warning" },
    ]);

    const empty = makeNonTuiCtx("print");
    await handleWatchSubcommand(undefined, empty.ctx, registry, makeProgress());
    assert.deepEqual(empty.notifications, [{ text: "No background runs.", level: "info" }]);
  });

  it("renders finished runs without an activity suffix using finishedAt elapsed", async () => {
    const registry = new BackgroundRunRegistry();
    const run = startRun(registry, { startedAt: 1_000 });
    completeRun(registry, run, 7_000);
    const progress = makeProgress({
      [run.id]: {
        currentActivity: "bash: stale",
        entries: [{ kind: "state", text: "completed" }],
      },
    });
    const { ctx, notifications } = makeNonTuiCtx("print");

    await handleWatchSubcommand(undefined, ctx, registry, progress);
    const text = notifications[0].text;
    assert.match(text, /bg-1 \| scout \| completed \| 6s/);
    assert.doesNotMatch(text, /bash: stale/);
    assert.match(text, /completed/);
  });
});

describe("handleWatchSubcommand TUI overlay", () => {
  it("opens ctx.ui.custom with the overlay options object", async () => {
    const registry = new BackgroundRunRegistry();
    const run = startRun(registry, { startedAt: Date.now() });
    const progress = makeProgress();
    const overlay = openOverlay({ registry, progress, requestedRunId: run.id });

    assert.deepEqual(overlay.customOptions, [
      {
        overlay: true,
        overlayOptions: { anchor: "center", width: "80%", maxHeight: "85%", margin: 1 },
      },
    ]);
    overlay.component.handleInput("q");
    await overlay.promise;
  });

  it("renders the styled header, transcript entries and help line within the width", async () => {
    const registry = new BackgroundRunRegistry();
    const run = startRun(registry, { startedAt: Date.now() });
    const progress = makeProgress({
      [run.id]: {
        currentActivity: "bash: sleep 1",
        entries: [
          { kind: "state", text: "started" },
          { kind: "tool_start", text: "bash: sleep 1" },
          { kind: "assistant", text: "hello from scout" },
        ],
      },
    });
    const overlay = openOverlay({ registry, progress, requestedRunId: run.id });
    const lines = overlay.component.render(60);

    assert.match(lines[0], /^\[accent\]bg-1 \| scout \| running \| \d+s \| bash: sleep 1$/);
    assert.equal(lines.some((line) => line === "started"), true);
    assert.equal(lines.some((line) => line === "bash: sleep 1"), true);
    assert.equal(lines.some((line) => line === "hello from scout"), true);
    assert.match(
      lines.at(-1),
      /^\[dim\]tab\/shift\+tab: runs up\/down\/page: scroll q\/esc: close$/,
    );
    for (const line of lines) {
      const visible = line.replace(/^\[(accent|dim)\]/, "");
      assert.ok(visible.length <= 60, `${line} should fit width 60`);
    }

    overlay.component.handleInput("q");
    await overlay.promise;
  });

  it("repaints on progress events and unsubscribes on close", async () => {
    const registry = new BackgroundRunRegistry();
    const run = startRun(registry, { startedAt: Date.now() });
    const tracker = {
      currentActivity: "writing response",
      entries: [{ kind: "state", text: "started" }],
    };
    const progress = makeProgress({ [run.id]: tracker });
    const overlay = openOverlay({ registry, progress, requestedRunId: run.id });

    assert.equal(progress.listenerCount(run.id), 1);
    const first = overlay.component.render(80);
    assert.equal(overlay.component.render(80), first, "same-width renders are cached");

    tracker.entries.push({ kind: "assistant", text: "new output" });
    progress.emit(run.id);
    assert.equal(overlay.renderRequests.length, 1, "a progress event requests a repaint");
    const second = overlay.component.render(80);
    assert.notEqual(second, first);
    assert.equal(second.some((line) => line === "new output"), true);

    overlay.component.handleInput("q");
    await overlay.promise;
    assert.equal(overlay.doneCalls(), 1);
    assert.equal(progress.listenerCount(run.id), 0);
  });

  it("cycles runs with tab and shift+tab in active-then-finished order", async () => {
    const registry = new BackgroundRunRegistry();
    const first = startRun(registry, { startedAt: 100 });
    const second = startRun(registry, { startedAt: 200 });
    const third = startRun(registry, { startedAt: 150 });
    const fourth = startRun(registry, { startedAt: 50 });
    completeRun(registry, third, 500);
    completeRun(registry, fourth, 600);
    // list order: active newest first [bg-2, bg-1], then finished [bg-4, bg-3]
    assert.deepEqual(
      registry.list().map((run) => run.id),
      [second.id, first.id, fourth.id, third.id],
    );
    const progress = makeProgress();
    const overlay = openOverlay({ registry, progress });

    const headerId = () => overlay.component.render(100)[0].match(/^\[accent\](bg-\d+)/)[1];
    assert.equal(headerId(), second.id);

    overlay.component.handleInput("\t");
    assert.equal(headerId(), first.id);
    overlay.component.handleInput("\t");
    assert.equal(headerId(), fourth.id);
    overlay.component.handleInput("\t");
    assert.equal(headerId(), third.id);
    overlay.component.handleInput("\t");
    assert.equal(headerId(), second.id, "tab wraps to the first run");

    overlay.component.handleInput("\x1b[Z");
    assert.equal(headerId(), third.id, "shift+tab wraps backwards");
    overlay.component.handleInput("\x1b[Z");
    assert.equal(headerId(), fourth.id);

    overlay.component.handleInput("q");
    await overlay.promise;
    assert.equal(overlay.doneCalls(), 1);
  });

  it("rebinds the progress listener when cycling runs", async () => {
    const registry = new BackgroundRunRegistry();
    const first = startRun(registry, { startedAt: 100 });
    const second = startRun(registry, { startedAt: 200 });
    const progress = makeProgress();
    const overlay = openOverlay({ registry, progress, requestedRunId: second.id });
    assert.equal(progress.listenerCount(second.id), 1);
    assert.equal(progress.listenerCount(first.id), 0);

    overlay.component.handleInput("\t");
    assert.equal(progress.listenerCount(second.id), 0);
    assert.equal(progress.listenerCount(first.id), 1);

    overlay.component.handleInput("q");
    await overlay.promise;
    assert.equal(progress.listenerCount(first.id), 0);
  });

  it("closes and calls done on escape", async () => {
    const registry = new BackgroundRunRegistry();
    const run = startRun(registry, { startedAt: Date.now() });
    const progress = makeProgress();
    const overlay = openOverlay({ registry, progress, requestedRunId: run.id });
    overlay.component.handleInput("\x1b");
    await overlay.promise;
    assert.equal(overlay.doneCalls(), 1);
    assert.equal(overlay.doneValue(), undefined);
    assert.equal(progress.listenerCount(run.id), 0);
  });

  it("regression: invokes a prototype matches method with the keybindings object as this", async () => {
    const registry = new BackgroundRunRegistry();
    const first = startRun(registry, { startedAt: 100 });
    const second = startRun(registry, { startedAt: 200 });
    const progress = makeProgress();
    const keybindings = new PrototypeKeybindings({ "tui.select.cancel": ["c"] });
    const overlay = openOverlay({
      registry,
      progress,
      requestedRunId: second.id,
      keybindings,
    });

    assert.doesNotThrow(
      () => overlay.component.handleInput("c"),
      "matches must not be detached from the keybindings object",
    );
    await overlay.promise;

    assert.equal(overlay.doneCalls(), 1);
    assert.equal(overlay.doneValue(), undefined);
    assert.equal(progress.listenerCount(second.id), 0);
    assert.equal(progress.listenerCount(first.id), 0);
    assert.equal(keybindings.calls.length, 1);
    assert.deepEqual(
      keybindings.calls.map(({ data, action }) => ({ data, action })),
      [{ data: "c", action: "tui.select.cancel" }],
    );
    assert.equal(keybindings.calls[0].thisArg, keybindings);
  });

  it("closes on q and escape without needing keybinding matches", async () => {
    for (const key of ["q", "\x1b"]) {
      const registry = new BackgroundRunRegistry();
      const run = startRun(registry, { startedAt: Date.now() });
      const progress = makeProgress();
      const keybindings = new PrototypeKeybindings({ "tui.select.cancel": ["c"] });
      const overlay = openOverlay({
        registry,
        progress,
        requestedRunId: run.id,
        keybindings,
      });

      assert.doesNotThrow(() => overlay.component.handleInput(key));
      await overlay.promise;
      assert.equal(overlay.doneCalls(), 1);
      assert.equal(overlay.doneValue(), undefined);
      assert.equal(progress.listenerCount(run.id), 0);
      assert.deepEqual(keybindings.calls, [], `${JSON.stringify(key)} short-circuits`);
    }
  });

  it("regression: cursor actions match on an object-method keybindings and cycle runs", async () => {
    const registry = new BackgroundRunRegistry();
    const first = startRun(registry, { startedAt: 100 });
    const second = startRun(registry, { startedAt: 200 });
    const progress = makeProgress();
    const keybindings = makeObjectMethodKeybindings({
      "tui.editor.cursorRight": ["r"],
      "tui.editor.cursorLeft": ["l"],
    });
    const overlay = openOverlay({
      registry,
      progress,
      requestedRunId: second.id,
      keybindings,
    });
    const headerId = () => overlay.component.render(100)[0].match(/^\[accent\](bg-\d+)/)[1];
    assert.equal(headerId(), second.id);

    assert.doesNotThrow(() => overlay.component.handleInput("r"));
    assert.equal(headerId(), first.id);
    assert.doesNotThrow(() => overlay.component.handleInput("l"));
    assert.equal(headerId(), second.id);

    assert.ok(
      keybindings.calls.some(
        (call) => call.data === "r" && call.action === "tui.editor.cursorRight",
      ),
    );
    assert.ok(
      keybindings.calls.some(
        (call) => call.data === "l" && call.action === "tui.editor.cursorLeft",
      ),
    );
    assert.equal(
      keybindings.calls.every((call) => call.thisArg === keybindings),
      true,
      "every matches() call must receive the keybindings object as this",
    );

    overlay.component.handleInput("q");
    await overlay.promise;
    assert.equal(overlay.doneCalls(), 1);
  });

  it("regression: page and line actions match on an object-method keybindings and scroll the transcript", async () => {
    const registry = new BackgroundRunRegistry();
    const run = startRun(registry, { startedAt: Date.now() });
    const entries = Array.from({ length: 40 }, (_, index) => ({
      kind: "assistant",
      text: `entry-${String(index).padStart(2, "0")}`,
    }));
    const progress = makeProgress({
      [run.id]: { currentActivity: undefined, entries },
    });
    const keybindings = makeObjectMethodKeybindings({
      "tui.select.pageUp": ["u"],
      "tui.select.pageDown": ["d"],
      "tui.select.up": ["k"],
      "tui.select.down": ["j"],
    });
    const overlay = openOverlay({
      registry,
      progress,
      requestedRunId: run.id,
      rows: 24,
      keybindings,
    });
    const visible = () => overlay.component.render(100);
    const has = (text) => visible().includes(text);

    // 20 entry rows fit below the header; scroll 0 shows the newest 20.
    assert.equal(has("entry-20"), true);
    assert.equal(has("entry-39"), true);
    assert.equal(has("entry-19"), false);

    // pageDown at scroll 0 clamps without moving.
    assert.doesNotThrow(() => overlay.component.handleInput("d"));
    assert.equal(has("entry-20"), true);
    assert.equal(has("entry-39"), true);

    // pageUp jumps back a page, then clamps at the top of the transcript.
    assert.doesNotThrow(() => overlay.component.handleInput("u"));
    assert.equal(has("entry-10"), true);
    assert.equal(has("entry-29"), true);
    assert.equal(has("entry-39"), false);

    assert.doesNotThrow(() => overlay.component.handleInput("u"));
    assert.equal(has("entry-00"), true);
    assert.equal(has("entry-19"), true);
    assert.equal(has("entry-20"), false);

    assert.doesNotThrow(() => overlay.component.handleInput("u"));
    assert.equal(has("entry-00"), true);
    assert.equal(has("entry-19"), true);

    // pageDown moves back a page, up/down move one line each.
    assert.doesNotThrow(() => overlay.component.handleInput("d"));
    assert.equal(has("entry-10"), true);
    assert.equal(has("entry-29"), true);

    assert.doesNotThrow(() => overlay.component.handleInput("k"));
    assert.equal(has("entry-09"), true);
    assert.equal(has("entry-28"), true);
    assert.equal(has("entry-29"), false);

    assert.doesNotThrow(() => overlay.component.handleInput("j"));
    assert.equal(has("entry-10"), true);
    assert.equal(has("entry-29"), true);

    for (const [data, action] of [
      ["u", "tui.select.pageUp"],
      ["d", "tui.select.pageDown"],
      ["k", "tui.select.up"],
      ["j", "tui.select.down"],
    ]) {
      assert.ok(
        keybindings.calls.some((call) => call.data === data && call.action === action),
        `expected matches(${JSON.stringify(data)}, ${JSON.stringify(action)})`,
      );
    }
    assert.equal(
      keybindings.calls.every((call) => call.thisArg === keybindings),
      true,
      "every matches() call must receive the keybindings object as this",
    );

    overlay.component.handleInput("q");
    await overlay.promise;
    assert.equal(overlay.doneCalls(), 1);
  });

  it("leaves the overlay open when keybindings.matches rejects every action", async () => {
    const registry = new BackgroundRunRegistry();
    const run = startRun(registry, { startedAt: 100 });
    const progress = makeProgress();
    const keybindings = new PrototypeKeybindings({ "tui.select.cancel": ["c"] });
    const overlay = openOverlay({
      registry,
      progress,
      requestedRunId: run.id,
      keybindings,
    });

    assert.doesNotThrow(() => overlay.component.handleInput("z"));
    assert.equal(overlay.doneCalls(), 0);
    assert.ok(keybindings.calls.length > 0);
    assert.equal(keybindings.calls.every((call) => call.data === "z"), true);
    assert.equal(keybindings.calls.every((call) => call.thisArg === keybindings), true);

    overlay.component.handleInput("q");
    await overlay.promise;
    assert.equal(overlay.doneCalls(), 1);
  });

  it("treats a non-function keybindings.matches as no match without throwing", async () => {
    for (const keybindings of [{}, { matches: null }, { matches: "nope" }]) {
      const registry = new BackgroundRunRegistry();
      const run = startRun(registry, { startedAt: Date.now() });
      const progress = makeProgress();
      const overlay = openOverlay({
        registry,
        progress,
        requestedRunId: run.id,
        keybindings,
      });

      assert.doesNotThrow(() => overlay.component.handleInput("z"));
      assert.equal(overlay.doneCalls(), 0);
      overlay.component.handleInput("q");
      await overlay.promise;
      assert.equal(overlay.doneCalls(), 1);
    }
  });
});
