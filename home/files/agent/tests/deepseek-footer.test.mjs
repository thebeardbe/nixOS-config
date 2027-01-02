// Tests for DeepSeek custom footer helpers, wrapper and controller wiring.
// All host footer modules and timers are injected stubs; no TUI is launched.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot([
  path.join("extensions", "lib", "deepseek-footer.ts"),
  path.join("extensions", "lib", "deepseek-footer-controller.ts"),
  path.join("extensions", "deepseek-balance.ts"),
]);
const load = (relative) => import(pathToFileURL(path.join(AGENT_ROOT, relative)).href);

const footerLib = await load("extensions/lib/deepseek-footer.ts");
const controllerLib = await load("extensions/lib/deepseek-footer-controller.ts");
const ext = await load("extensions/deepseek-balance.ts");

const {
  injectBalanceIntoStatsLine,
  createSessionFacade,
  DeepseekFooterComponent,
} = footerLib;
const { createFooterController, DEEPSEEK_BALANCE_STATUS_KEY } = controllerLib;
const { createDeepseekBalanceExtension } = ext;

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
const dim = (text) => `\x1b[2m${text}\x1b[22m`;
const stripAnsi = (text) => text.replace(ANSI_RE, "");

function isWide(codePoint) {
  return (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  );
}

function displayWidth(text) {
  let width = 0;
  for (const char of stripAnsi(text)) {
    width += isWide(char.codePointAt(0)) ? 2 : 1;
  }
  return width;
}

function makeLine(width, left, block) {
  const padding = width - displayWidth(left) - displayWidth(block);
  assert.ok(padding >= 0, `line does not fit in width ${width}`);
  return left + " ".repeat(padding) + block;
}

function simpleTruncate(text, maxWidth, ellipsis = "...") {
  if (displayWidth(text) <= maxWidth) return text;
  if (maxWidth <= 0) return "";
  if (ellipsis.length >= maxWidth) return ellipsis.slice(0, maxWidth);
  return text.slice(0, Math.max(0, maxWidth - ellipsis.length)) + ellipsis;
}

const utils = { visibleWidth: displayWidth, truncateToWidth: simpleTruncate };

const BALANCE = "deepseek $4.84 | peak (ends in 01:23)";
const MODEL_BLOCK = "(deepseek) deepseek-chat";

describe("injectBalanceIntoStatsLine", () => {
  it("inserts the full balance before the provider/model block and preserves width", () => {
    const width = 100;
    const left = "stats 42%";
    const line = makeLine(width, left, MODEL_BLOCK);
    const out = injectBalanceIntoStatsLine(
      line,
      BALANCE,
      "deepseek-chat",
      "deepseek",
      width,
      (text) => text,
      utils,
    );
    const paddingRest =
      width - displayWidth(left) - displayWidth(BALANCE) - 2 - displayWidth(MODEL_BLOCK);
    assert.equal(out, left + " ".repeat(paddingRest) + BALANCE + "  " + MODEL_BLOCK);
    assert.equal(displayWidth(out), width);
    assert.equal(out.split(MODEL_BLOCK).length - 1, 1, "model block should stay intact once");
    assert.ok(out.indexOf(BALANCE) < out.indexOf(MODEL_BLOCK));
  });

  it("applies dim styling around the inserted balance and separator", () => {
    const width = 100;
    const left = "stats 42%";
    const line = makeLine(width, left, MODEL_BLOCK);
    const out = injectBalanceIntoStatsLine(
      line,
      BALANCE,
      "deepseek-chat",
      "deepseek",
      width,
      dim,
      utils,
    );
    const paddingRest =
      width - displayWidth(left) - displayWidth(BALANCE) - 2 - displayWidth(MODEL_BLOCK);
    assert.equal(
      out,
      left + " ".repeat(paddingRest) + dim(`${BALANCE}  `) + MODEL_BLOCK,
    );
    assert.equal(displayWidth(out), width);
  });

  it("handles a line without a provider prefix", () => {
    const width = 100;
    const left = "stats";
    const line = makeLine(width, left, "deepseek-chat");
    const out = injectBalanceIntoStatsLine(
      line,
      BALANCE,
      "deepseek-chat",
      undefined,
      width,
      (text) => text,
      utils,
    );
    const paddingRest = width - displayWidth(left) - displayWidth(BALANCE) - 2 - displayWidth("deepseek-chat");
    assert.equal(
      out,
      left + " ".repeat(paddingRest) + BALANCE + "  deepseek-chat",
    );
    assert.equal(displayWidth(out), width);
  });

  it("truncates the balance when narrow and keeps the width and model block intact", () => {
    const width = 60;
    const left = "stats";
    const line = makeLine(width, left, MODEL_BLOCK);
    const padding = width - displayWidth(left) - displayWidth(MODEL_BLOCK);
    const available = padding - 2;
    assert.ok(available >= 12 && available < displayWidth(BALANCE));
    const expectedTruncated = BALANCE.slice(0, available - 3) + "...";
    const out = injectBalanceIntoStatsLine(
      line,
      BALANCE,
      "deepseek-chat",
      "deepseek",
      width,
      (text) => text,
      utils,
    );
    assert.equal(out, left + expectedTruncated + "  " + MODEL_BLOCK);
    assert.equal(displayWidth(out), width);
    assert.ok(!out.includes(BALANCE));
    assert.ok(out.includes("..."));
    assert.ok(out.endsWith(MODEL_BLOCK));
  });

  it("leaves the line unchanged when the padding is too tiny", () => {
    const left = "stats";
    const width = displayWidth(left) + 13 + displayWidth(MODEL_BLOCK);
    const line = makeLine(width, left, MODEL_BLOCK);
    const out = injectBalanceIntoStatsLine(
      line,
      BALANCE,
      "deepseek-chat",
      "deepseek",
      width,
      dim,
      utils,
    );
    assert.equal(out, line);
  });

  it("still inserts at the minimum available balance width boundary", () => {
    const left = "stats";
    const width = displayWidth(left) + 14 + displayWidth(MODEL_BLOCK);
    const line = makeLine(width, left, MODEL_BLOCK);
    const out = injectBalanceIntoStatsLine(
      line,
      BALANCE,
      "deepseek-chat",
      "deepseek",
      width,
      (text) => text,
      utils,
    );
    assert.notEqual(out, line);
    assert.equal(displayWidth(out), width);
    assert.ok(out.endsWith(MODEL_BLOCK));
    assert.ok(out.includes("..."));
  });

  it("handles ANSI styled input without corrupting styling or visible width", () => {
    const width = 100;
    const leftPlain = "stats 42%";
    const styledLine =
      "\x1b[36mstats 42%\x1b[0m" +
      " ".repeat(width - leftPlain.length - MODEL_BLOCK.length) +
      `\x1b[35m${MODEL_BLOCK}\x1b[0m`;
    const out = injectBalanceIntoStatsLine(
      styledLine,
      BALANCE,
      "deepseek-chat",
      "deepseek",
      width,
      dim,
      utils,
    );
    const paddingRest =
      width - leftPlain.length - BALANCE.length - 2 - MODEL_BLOCK.length;
    assert.equal(
      stripAnsi(out),
      leftPlain + " ".repeat(paddingRest) + BALANCE + "  " + MODEL_BLOCK,
    );
    assert.equal(displayWidth(out), width);
    assert.ok(out.includes("\x1b[36mstats 42%\x1b[0m"));
    assert.ok(out.includes(dim(`${BALANCE}  `)));
    assert.ok(out.endsWith(`\x1b[35m${MODEL_BLOCK}\x1b[0m`));
  });

  it("inserts a dimmed balance into the real FooterComponent dim-wrapped stats/model line", () => {
    const width = 100;
    const stats = "stats 42%";
    const modelBlock = "(deepseek) deepseek-chat";
    const padding = " ".repeat(
      width - displayWidth(stats) - displayWidth(modelBlock),
    );
    const line = dim(stats) + dim(padding + modelBlock);
    const out = injectBalanceIntoStatsLine(
      line,
      BALANCE,
      "deepseek-chat",
      "deepseek",
      width,
      dim,
      utils,
    );
    const expectedPadding =
      width - displayWidth(stats) - displayWidth(BALANCE) - 2 - displayWidth(modelBlock);
    assert.equal(
      stripAnsi(out),
      stats + " ".repeat(expectedPadding) + BALANCE + "  " + modelBlock,
    );
    assert.equal(displayWidth(out), displayWidth(line));
    assert.equal(displayWidth(out), width);
    assert.ok(
      out.includes(dim(`${BALANCE}  `)),
      "balance and separator should be inserted dimmed",
    );
    assert.ok(
      out.endsWith(dim(modelBlock)),
      "model block should stay intact, dimmed and right-aligned",
    );
    assert.equal(out.split(modelBlock).length - 1, 1);
  });

  it("handles an ANSI-styled balance in the real FooterComponent line", () => {
    const width = 100;
    const stats = "stats 42%";
    const modelBlock = "(deepseek) deepseek-chat";
    const padding = " ".repeat(
      width - displayWidth(stats) - displayWidth(modelBlock),
    );
    const line = dim(stats) + dim(padding + modelBlock);
    const ansiBalance = `\x1b[33m${BALANCE}\x1b[0m`;
    const out = injectBalanceIntoStatsLine(
      line,
      ansiBalance,
      "deepseek-chat",
      "deepseek",
      width,
      dim,
      utils,
    );
    const expectedPadding =
      width - displayWidth(stats) - displayWidth(BALANCE) - 2 - displayWidth(modelBlock);
    assert.equal(
      stripAnsi(out),
      stats + " ".repeat(expectedPadding) + BALANCE + "  " + modelBlock,
    );
    assert.equal(displayWidth(out), displayWidth(line));
    assert.equal(displayWidth(out), width);
    assert.ok(out.includes("\x1b[33m"), "balance ANSI color should be preserved");
    assert.ok(out.includes("\x1b[0m"), "balance ANSI reset should be preserved");
    assert.ok(
      out.includes(dim(`${ansiBalance}  `)),
      "ANSI balance and separator should be wrapped in dim",
    );
    assert.ok(out.endsWith(dim(modelBlock)));
    assert.equal(out.split(modelBlock).length - 1, 1);
  });

  it("preserves width with wide unicode balance text", () => {
    const width = 100;
    const left = "stats";
    const line = makeLine(width, left, MODEL_BLOCK);
    const unicodeBalance = "deepseek ¥4.84 | 峰值 (ends in 01:23)";
    const out = injectBalanceIntoStatsLine(
      line,
      unicodeBalance,
      "deepseek-chat",
      "deepseek",
      width,
      (text) => text,
      utils,
    );
    assert.equal(displayWidth(out), width);
    assert.ok(stripAnsi(out).includes(unicodeBalance));
    assert.ok(stripAnsi(out).endsWith(MODEL_BLOCK));
  });

  it("leaves the line unchanged for missing or invalid inputs", () => {
    const line = makeLine(100, "stats", MODEL_BLOCK);
    const cases = [
      ["", BALANCE, "deepseek-chat", "deepseek", 100],
      [line, "", "deepseek-chat", "deepseek", 100],
      [line, BALANCE, "", "deepseek", 100],
      [line, BALANCE, "missing-model", "deepseek", 100],
      [line, BALANCE, "deepseek-chat", "deepseek", 0],
      [line, BALANCE, "deepseek-chat", "deepseek", -10],
      [line, BALANCE, "deepseek-chat", "deepseek", Number.NaN],
      ["x(deepseek) deepseek-chat", BALANCE, "deepseek-chat", "deepseek", 100],
    ];
    for (const [inputLine, balance, modelId, provider, width] of cases) {
      assert.equal(
        injectBalanceIntoStatsLine(
          inputLine,
          balance,
          modelId,
          provider,
          width,
          dim,
          utils,
        ),
        inputLine,
      );
    }
  });
});

function createBaseComponent(lines) {
  const calls = [];
  return {
    calls,
    render(width) {
      calls.push(["render", width]);
      return lines;
    },
    setSession(session) {
      calls.push(["setSession", session]);
    },
    setAutoCompactEnabled(enabled) {
      calls.push(["setAutoCompactEnabled", enabled]);
    },
    invalidate() {
      calls.push(["invalidate"]);
    },
    dispose() {
      calls.push(["dispose"]);
    },
  };
}

describe("DeepseekFooterComponent", () => {
  it("splices the balance into the second rendered line without mutating base lines", () => {
    const width = 100;
    const lines = ["header", makeLine(width, "stats", MODEL_BLOCK), "status"];
    const base = createBaseComponent(lines);
    const component = new DeepseekFooterComponent({
      base,
      getBalanceText: () => BALANCE,
      getModelId: () => "deepseek-chat",
      getProvider: () => "deepseek",
      themeFgDim: (text) => text,
      utils,
    });
    const out = component.render(width);
    assert.equal(out.length, 3);
    assert.equal(out[0], "header");
    assert.equal(out[2], "status");
    assert.ok(out[1].includes(BALANCE));
    assert.ok(out[1].endsWith(MODEL_BLOCK));
    assert.equal(displayWidth(out[1]), width);
    assert.equal(lines[1], makeLine(width, "stats", MODEL_BLOCK));
    assert.deepEqual(base.calls, [["render", width]]);
  });

  it("leaves lines unchanged when balance or model id is unavailable or base is short", () => {
    const width = 100;
    const twoLines = ["header", makeLine(width, "stats", MODEL_BLOCK)];
    for (const options of [
      { getBalanceText: () => undefined, getModelId: () => "deepseek-chat" },
      { getBalanceText: () => BALANCE, getModelId: () => undefined },
    ]) {
      const base = createBaseComponent(twoLines);
      const component = new DeepseekFooterComponent({
        base,
        getProvider: () => "deepseek",
        themeFgDim: (text) => text,
        utils,
        ...options,
      });
      assert.deepEqual(component.render(width), twoLines);
    }
    const oneLine = ["only header"];
    const base = createBaseComponent(oneLine);
    const component = new DeepseekFooterComponent({
      base,
      getBalanceText: () => BALANCE,
      getModelId: () => "deepseek-chat",
      getProvider: () => "deepseek",
      themeFgDim: (text) => text,
      utils,
    });
    assert.deepEqual(component.render(width), oneLine);
  });

  it("delegates lifecycle methods to the wrapped footer when present", () => {
    const base = createBaseComponent([]);
    const component = new DeepseekFooterComponent({
      base,
      getBalanceText: () => undefined,
      getModelId: () => undefined,
      getProvider: () => undefined,
      themeFgDim: (text) => text,
      utils,
    });
    component.setSession("session-1");
    component.setAutoCompactEnabled(true);
    component.invalidate();
    component.dispose();
    assert.deepEqual(base.calls, [
      ["setSession", "session-1"],
      ["setAutoCompactEnabled", true],
      ["invalidate"],
      ["dispose"],
    ]);
    const minimal = new DeepseekFooterComponent({
      base: { render: () => [] },
      getBalanceText: () => undefined,
      getModelId: () => undefined,
      getProvider: () => undefined,
      themeFgDim: (text) => text,
      utils,
    });
    assert.doesNotThrow(() => {
      minimal.setSession("x");
      minimal.setAutoCompactEnabled(false);
      minimal.invalidate();
      minimal.dispose();
    });
  });
});

describe("createSessionFacade", () => {
  it("reads latest session, model, thinking level and context usage through getters", () => {
    const first = {
      sessionManager: { id: "one" },
      model: { id: "deepseek-chat", provider: "deepseek" },
      thinkingLevel: "low",
      getContextUsage: () => ({ used: 10 }),
    };
    const second = {
      sessionManager: { id: "two" },
      model: { id: "deepseek-reasoner", provider: "deepseek" },
      thinkingLevel: "high",
      getContextUsage: () => ({ used: 20 }),
    };
    let current = first;
    const facade = createSessionFacade(() => current);

    assert.equal(facade.sessionManager, first.sessionManager);
    assert.equal(facade.model, first.model);
    assert.deepEqual(facade.state, {
      model: first.model,
      thinkingLevel: "low",
    });
    assert.equal(facade.routedModel, undefined);
    assert.deepEqual(facade.getContextUsage(), { used: 10 });
    assert.equal(facade.modelRuntime.isUsingSubscription(), false);

    current = second;
    assert.equal(facade.sessionManager, second.sessionManager);
    assert.equal(facade.model, second.model);
    assert.deepEqual(facade.state, {
      model: second.model,
      thinkingLevel: "high",
    });
    assert.deepEqual(facade.getContextUsage(), { used: 20 });
    assert.equal(facade.modelRuntime.isUsingSubscription(), false);
  });

  it("returns undefined fields when there is no current context", () => {
    const facade = createSessionFacade(() => undefined);
    assert.equal(facade.sessionManager, undefined);
    assert.equal(facade.model, undefined);
    assert.deepEqual(facade.state, { model: undefined, thinkingLevel: undefined });
    assert.equal(facade.getContextUsage(), undefined);
    assert.equal(facade.routedModel, undefined);
    assert.equal(facade.modelRuntime.isUsingSubscription(), false);
  });
});

function createStubFooterModules(options = {}) {
  const instances = [];
  class StubFooterComponent {
    constructor(session, footerData) {
      if (options.throwInFooter) throw new Error("footer component boom");
      this.session = session;
      this.footerData = footerData;
      instances.push(this);
    }
    render(width) {
      return [
        "header",
        makeLine(width, "stats", MODEL_BLOCK),
        "status",
      ];
    }
  }
  return {
    instances,
    modules: {
      FooterComponent: StubFooterComponent,
      visibleWidth: displayWidth,
      truncateToWidth: simpleTruncate,
    },
  };
}

describe("footer controller", () => {
  it("installs a factory in TUI, requests renders instead of status, and restores on demand", async () => {
    const statuses = [];
    const footerCalls = [];
    const logs = [];
    let renders = 0;
    const fakeTui = {
      requestRender() {
        renders += 1;
      },
    };
    const ctx = {
      mode: "tui",
      model: { id: "deepseek-chat", provider: "deepseek" },
      ui: {
        setStatus(key, value) {
          statuses.push({ key, value });
        },
        setFooter(factory) {
          footerCalls.push(factory);
          if (typeof factory === "function") {
            factory(fakeTui, { fg: (_color, text) => dim(text) }, {});
          }
        },
      },
    };
    const { modules, instances } = createStubFooterModules();
    const controller = createFooterController({
      getCtx: () => ctx,
      getBalanceText: () => BALANCE,
      log: (message) => logs.push(message),
      footerModules: modules,
    });

    assert.equal(await controller.ensureCustomFooter(ctx), true);
    assert.equal(footerCalls.length, 1);
    assert.equal(typeof footerCalls[0], "function");
    assert.equal(instances.length, 1);
    assert.equal(
      instances[0].session.sessionManager,
      undefined,
    );
    assert.equal(instances[0].session.model, ctx.model);
    assert.equal(instances[0].session.routedModel, undefined);
    assert.equal(instances[0].session.modelRuntime.isUsingSubscription(), false);
    assert.deepEqual(statuses, [{ key: DEEPSEEK_BALANCE_STATUS_KEY, value: undefined }]);

    controller.updateBalanceDisplay(ctx);
    assert.equal(renders, 1);
    assert.deepEqual(statuses, [{ key: DEEPSEEK_BALANCE_STATUS_KEY, value: undefined }]);
    assert.equal(logs.length, 0);

    controller.restoreBuiltinFooter(ctx);
    assert.equal(footerCalls.length, 2);
    assert.equal(footerCalls[1], undefined);
    assert.equal(statuses.at(-1).value, undefined);

    controller.updateBalanceDisplay(ctx);
    assert.equal(renders, 1);
    assert.equal(statuses.at(-1).value, BALANCE);
  });

  it("returns false without warning for non-TUI or missing setFooter and uses setStatus", async () => {
    const statuses = [];
    const footerCalls = [];
    const logs = [];
    const ctx = {
      mode: "print",
      model: { id: "deepseek-chat", provider: "deepseek" },
      ui: {
        setStatus(key, value) {
          statuses.push({ key, value });
        },
        setFooter(factory) {
          footerCalls.push(factory);
        },
      },
    };
    const { modules } = createStubFooterModules();
    const controller = createFooterController({
      getCtx: () => ctx,
      getBalanceText: () => BALANCE,
      log: (message) => logs.push(message),
      footerModules: modules,
    });
    assert.equal(await controller.ensureCustomFooter(ctx), false);
    controller.updateBalanceDisplay(ctx);
    assert.equal(footerCalls.length, 0);
    assert.equal(logs.length, 0);
    assert.deepEqual(statuses, [{ key: DEEPSEEK_BALANCE_STATUS_KEY, value: BALANCE }]);

    const tuiNoSetter = {
      mode: "tui",
      model: ctx.model,
      ui: { setStatus: ctx.ui.setStatus },
    };
    const controller2 = createFooterController({
      getCtx: () => tuiNoSetter,
      getBalanceText: () => BALANCE,
      log: (message) => logs.push(message),
      footerModules: modules,
    });
    assert.equal(await controller2.ensureCustomFooter(tuiNoSetter), false);
    assert.equal(logs.length, 0);
  });

  it("falls back with a single warning when setFooter throws", async () => {
    const logs = [];
    const statuses = [];
    const ctx = {
      mode: "tui",
      model: { id: "deepseek-chat", provider: "deepseek" },
      ui: {
        setStatus(key, value) {
          statuses.push({ key, value });
        },
        setFooter() {
          throw new Error("setFooter exploded");
        },
      },
    };
    const { modules } = createStubFooterModules();
    const controller = createFooterController({
      getCtx: () => ctx,
      getBalanceText: () => BALANCE,
      log: (message) => logs.push(message),
      footerModules: modules,
    });
    assert.equal(await controller.ensureCustomFooter(ctx), false);
    assert.equal(await controller.ensureCustomFooter(ctx), false);
    controller.updateBalanceDisplay(ctx);
    assert.equal(statuses.at(-1).value, BALANCE);
    assert.equal(logs.length, 1);
    assert.ok(logs[0].includes("custom footer unavailable, using status line"));
    assert.ok(logs[0].includes("setFooter exploded"));
  });

  it("falls back with a single warning when FooterComponent construction throws", async () => {
    const logs = [];
    const statuses = [];
    const footerCalls = [];
    const ctx = {
      mode: "tui",
      model: { id: "deepseek-chat", provider: "deepseek" },
      ui: {
        setStatus(key, value) {
          statuses.push({ key, value });
        },
        setFooter(factory) {
          footerCalls.push(factory);
          if (typeof factory === "function") {
            factory(
              { requestRender() {} },
              { fg: (_color, text) => dim(text) },
              {},
            );
          }
        },
      },
    };
    const { modules } = createStubFooterModules({ throwInFooter: true });
    const controller = createFooterController({
      getCtx: () => ctx,
      getBalanceText: () => BALANCE,
      log: (message) => logs.push(message),
      footerModules: modules,
    });
    assert.equal(await controller.ensureCustomFooter(ctx), false);
    assert.equal(await controller.ensureCustomFooter(ctx), false);
    controller.updateBalanceDisplay(ctx);
    assert.equal(footerCalls.length, 2);
    assert.equal(statuses.at(-1).value, BALANCE);
    assert.equal(logs.length, 1);
    assert.ok(logs[0].includes("footer component boom"));
  });

  it("falls back with a single warning when host module loading fails", async () => {
    const logs = [];
    const statuses = [];
    let loadCalls = 0;
    const ctx = {
      mode: "tui",
      model: { id: "deepseek-chat", provider: "deepseek" },
      ui: {
        setStatus(key, value) {
          statuses.push({ key, value });
        },
        setFooter() {},
      },
    };
    const controller = createFooterController({
      getCtx: () => ctx,
      getBalanceText: () => BALANCE,
      log: (message) => logs.push(message),
      loadFooterModules: async () => {
        loadCalls += 1;
        throw new Error("module load failed");
      },
    });
    assert.equal(await controller.ensureCustomFooter(ctx), false);
    assert.equal(await controller.ensureCustomFooter(ctx), false);
    controller.updateBalanceDisplay(ctx);
    assert.equal(loadCalls, 1);
    assert.equal(statuses.at(-1).value, BALANCE);
    assert.equal(logs.length, 1);
    assert.ok(logs[0].includes("module load failed"));
  });
});

function createPi() {
  const handlers = new Map();
  const commands = new Map();
  return {
    handlers,
    commands,
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    async emit(name, event, ctx) {
      for (const fn of handlers.get(name) ?? []) {
        await fn(event, ctx);
      }
    },
  };
}

function createTimers() {
  const timers = [];
  let nextId = 1;
  const setInterval = (fn, ms) => {
    const handle = {
      id: nextId++,
      ms,
      fn,
      cleared: false,
      unrefCalled: false,
      unref() {
        this.unrefCalled = true;
      },
    };
    timers.push(handle);
    return handle;
  };
  const clearInterval = (handle) => {
    if (handle && typeof handle === "object") handle.cleared = true;
  };
  return {
    timers,
    setInterval,
    clearInterval,
    active: () => timers.filter((timer) => !timer.cleared),
  };
}

async function waitFor(predicate, label = "condition") {
  for (let i = 0; i < 100; i += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function flushAsync() {
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.resolve();
}

function lastStatus(statuses) {
  for (let i = statuses.length - 1; i >= 0; i -= 1) {
    if (statuses[i].key === DEEPSEEK_BALANCE_STATUS_KEY) return statuses[i].value;
  }
  return undefined;
}

function setupExtension(options = {}) {
  const mode = "mode" in options ? options.mode : "tui";
  const provider = options.provider ?? "deepseek";
  const apiKey = "apiKey" in options ? options.apiKey : "sk-test-secret";
  const startMs = options.startMs ?? Date.parse("2026-03-11T02:00:00Z");
  const pi = createPi();
  const timers = createTimers();
  const clock = { now: startMs };
  const logs = [];
  const fetches = [];
  const notifications = [];
  const statuses = [];
  const setFooterEvents = [];
  const rendered = [];
  let renderRequests = 0;
  const footer = createStubFooterModules(options);
  const fakeTui = {
    requestRender() {
      renderRequests += 1;
    },
  };
  const theme = { fg: (_color, text) => dim(text) };
  const ui = {
    setStatus(key, value) {
      statuses.push({ key, value });
    },
    setFooter(factory) {
      setFooterEvents.push(factory);
      if (options.throwSetFooter) throw new Error("setFooter failed");
      if (typeof factory === "function") {
        rendered.push(factory(fakeTui, theme, {}));
      }
    },
    notify(message, level) {
      notifications.push({ message, level });
    },
  };
  const makeCtx = (overrides = {}) => ({
    mode,
    model: {
      id: overrides.modelId ?? "deepseek-chat",
      provider: overrides.provider ?? provider,
    },
    thinkingLevel: overrides.thinkingLevel ?? "low",
    sessionManager: overrides.sessionManager ?? { id: "session-1" },
    getContextUsage: overrides.getContextUsage ?? (() => ({ used: 12 })),
    modelRegistry: {
      async getApiKeyForProvider() {
        return apiKey;
      },
    },
    ui,
  });
  const ctx = makeCtx();

  createDeepseekBalanceExtension(pi, {
    now: () => clock.now,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    env: {},
    log: (message) => logs.push(message),
    footerModules: footer.modules,
    fetchBalance: async (key) => {
      fetches.push(key);
      return {
        ok: true,
        isAvailable: true,
        balances: [{ currency: "CNY", total: 10, granted: 2, toppedUp: 8 }],
      };
    },
  });

  return {
    pi,
    ctx,
    makeCtx,
    timers,
    logs,
    fetches,
    notifications,
    statuses,
    setFooterEvents,
    rendered,
    footerInstances: footer.instances,
    renderRequests: () => renderRequests,
    advance(ms) {
      clock.now += ms;
    },
  };
}

describe("extension footer wiring", () => {
  it("installs the custom footer for deepseek TUI and repaints through captured tui", async () => {
    const t = setupExtension();
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    await waitFor(() => t.renderRequests() >= 1, "initial repaint request");

    assert.equal(t.setFooterEvents.length, 1);
    assert.equal(typeof t.setFooterEvents[0], "function");
    assert.equal(t.rendered.length, 1);
    assert.equal(t.footerInstances.length, 1);
    assert.equal(t.footerInstances[0].session.model, t.ctx.model);
    assert.equal(t.footerInstances[0].session.routedModel, undefined);
    assert.equal(
      t.footerInstances[0].session.modelRuntime.isUsingSubscription(),
      false,
    );
    assert.equal(t.footerInstances[0].session.state.thinkingLevel, "low");
    assert.deepEqual(t.footerInstances[0].session.getContextUsage(), { used: 12 });

    for (const entry of t.statuses) {
      assert.equal(
        entry.value,
        undefined,
        `TUI should not write balance to status line: ${JSON.stringify(entry)}`,
      );
    }

    const width = 100;
    const lines = t.rendered[0].render(width);
    assert.equal(displayWidth(lines[1]), width);
    assert.ok(lines[1].includes("deepseek ¥10.00 | peak (ends in 02:00)"));
    assert.ok(lines[1].endsWith(MODEL_BLOCK));
  });

  it("requests repaints on peak ticks without fetching and keeps session facade live", async () => {
    const t = setupExtension();
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    await waitFor(() => t.renderRequests() >= 1, "initial repaint request");

    const rendersBefore = t.renderRequests();
    const peakTimer = t.timers.timers.find((timer) => timer.ms === 30_000);
    assert.ok(peakTimer, "expected peak ticker");
    t.advance(30_000);
    peakTimer.fn();
    await flushAsync();
    assert.equal(t.renderRequests(), rendersBefore + 1);
    assert.equal(t.fetches.length, 1);

    const base = t.footerInstances[0];
    t.ctx.model = { id: "deepseek-reasoner", provider: "deepseek" };
    t.ctx.thinkingLevel = "high";
    assert.equal(base.session.model.id, "deepseek-reasoner");
    assert.equal(base.session.state.model.id, "deepseek-reasoner");
    assert.equal(base.session.state.thinkingLevel, "high");
  });

  it("restores the builtin footer and stops timers on switch away and reinstalls on return", async () => {
    const t = setupExtension();
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    await waitFor(() => t.renderRequests() >= 1, "initial repaint request");
    assert.equal(t.timers.active().length, 2);

    const openaiCtx = t.makeCtx({ provider: "openai" });
    await t.pi.emit("model_select", { model: { provider: "openai" } }, openaiCtx);
    assert.equal(t.setFooterEvents.length, 2);
    assert.equal(t.setFooterEvents[1], undefined);
    assert.equal(t.timers.active().length, 0);
    assert.equal(lastStatus(t.statuses), undefined);

    const deepseekCtx = t.makeCtx({ provider: "deepseek" });
    await t.pi.emit("model_select", { model: { provider: "deepseek" } }, deepseekCtx);
    await waitFor(() => t.fetches.length === 2, "switch-back fetch");
    assert.equal(t.setFooterEvents.length, 3);
    assert.equal(typeof t.setFooterEvents[2], "function");
    assert.equal(t.timers.active().length, 2);
    await waitFor(() => lastStatus(t.statuses) === undefined, "no TUI status");
  });

  it("restores the builtin footer on session_shutdown", async () => {
    const t = setupExtension();
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => t.fetches.length === 1, "initial fetch");
    await waitFor(() => t.renderRequests() >= 1, "initial repaint request");

    await t.pi.emit("session_shutdown", {}, t.ctx);
    assert.equal(t.setFooterEvents.at(-1), undefined);
    assert.equal(t.timers.active().length, 0);
    assert.equal(lastStatus(t.statuses), undefined);
  });

  it("uses setStatus and never setFooter in non-TUI modes", async () => {
    const t = setupExtension({ mode: "print" });
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => typeof lastStatus(t.statuses) === "string", "status line");
    assert.equal(t.setFooterEvents.length, 0);
    assert.equal(t.rendered.length, 0);
    assert.equal(lastStatus(t.statuses), "deepseek ¥10.00 | peak (ends in 02:00)");
  });

  it("falls back to setStatus with one warning when setFooter throws", async () => {
    const t = setupExtension({ throwSetFooter: true });
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => typeof lastStatus(t.statuses) === "string", "fallback status");
    assert.equal(lastStatus(t.statuses), "deepseek ¥10.00 | peak (ends in 02:00)");

    await t.pi.emit("model_select", { model: { provider: "deepseek" } }, t.makeCtx());
    await flushAsync();
    assert.equal(lastStatus(t.statuses), "deepseek ¥10.00 | peak (ends in 02:00)");
    assert.equal(
      t.logs.filter((line) => line.includes("custom footer unavailable")).length,
      1,
    );
    assert.equal(t.setFooterEvents.length, 2);
  });

  it("falls back to setStatus with one warning when the footer component throws", async () => {
    const t = setupExtension({ throwInFooter: true });
    await t.pi.emit("session_start", {}, t.ctx);
    await waitFor(() => typeof lastStatus(t.statuses) === "string", "fallback status");
    assert.equal(lastStatus(t.statuses), "deepseek ¥10.00 | peak (ends in 02:00)");
    assert.equal(t.rendered.length, 0);

    await t.pi.emit("model_select", { model: { provider: "deepseek" } }, t.makeCtx());
    await flushAsync();
    assert.equal(lastStatus(t.statuses), "deepseek ¥10.00 | peak (ends in 02:00)");
    assert.equal(
      t.logs.filter((line) => line.includes("custom footer unavailable")).length,
      1,
    );
    assert.equal(t.setFooterEvents.length, 2);
  });
});
