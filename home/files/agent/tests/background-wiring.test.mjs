// Wiring tests for extensions/subagent/background.ts.
//
// background.ts pulls in the pi runtime and spawns child processes, so this
// test installs module hooks that replace the pi packages, typebox and the
// child runner with hermetic stubs. It then drives the registered tools,
// /subagents command, event handlers and footer status through a fake pi API.

import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(path.join("extensions", "subagent", "background.ts"));
const BACKGROUND_MODULE = path.join(AGENT_ROOT, "extensions", "subagent", "background.ts");
const INDEX_MODULE = path.join(AGENT_ROOT, "extensions", "subagent", "index.ts");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-wiring-"));
const agentDir = path.join(tempRoot, "agent");
const projectDir = path.join(tempRoot, "project");
fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
fs.mkdirSync(projectDir, { recursive: true });
fs.writeFileSync(
  path.join(agentDir, "agents", "scout.md"),
  "---\nname: scout\ndescription: Test scout agent\n---\nYou are scout.\n",
);

const ORIGINAL_PROGRAM_STATUS = process.env.PI_PROGRAM_STATUS;
process.env.PI_PROGRAM_STATUS = "0";

globalThis.__piSubagentWiring = {
  agentDir,
  herdrAddress: undefined,
  herdrWarn: undefined,
  herdrInstanceId: undefined,
  progressLogStarts: [],
  runHandler: async () => {
    throw new Error("test did not install a run handler");
  },
};

const STUB_PI = String.raw`
export const CONFIG_DIR_NAME = ".pi";
export function getAgentDir() { return globalThis.__piSubagentWiring.agentDir; }
export function parseFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) return { frontmatter: {}, body: content };
  const frontmatter = {};
  for (const line of match[1].split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index > 0) frontmatter[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return { frontmatter, body: match[2] };
}
export async function withFileMutationQueue(_key, fn) { return await fn(); }
`;

const STUB_TYPEBOX = `
export const Type = {
  Object: (properties, options) => ({ type: "object", properties, ...options }),
  String: (options) => ({ type: "string", ...options }),
  Optional: (schema) => schema,
  Array: (items, options) => ({ type: "array", items, ...options }),
  Boolean: (options) => ({ type: "boolean", ...options }),
  Number: (options) => ({ type: "number", ...options }),
};
`;

const STUB_PI_AI = `
export function StringEnum(values, options) {
  return { type: "string", enum: values, ...options };
}
`;

const STUB_RUN = `
export async function runSingleAgent(...args) {
  return await globalThis.__piSubagentWiring.runHandler(...args);
}
`;

const STUB_HERDR = `
export function createHerdrMirror(options = {}) {
  globalThis.__piSubagentWiring.herdrInstanceId = options.instanceId;
  return {
    launch(request) {
      const address = globalThis.__piSubagentWiring.herdrAddress;
      if (address) request.onAddress(address);
      const warning = globalThis.__piSubagentWiring.herdrWarn;
      if (warning) request.warn(warning);
    },
    resetSession() {},
  };
}
`;

const STUB_PROGRESS_LOG = `
export const PROGRESS_LOG_DIR = "/tmp/pi-subagents";
export function progressLogPath(instanceId, runId) {
  return "/tmp/pi-subagents/" + instanceId + "-" + runId + ".jsonl";
}
export function createProgressLog(start) {
  globalThis.__piSubagentWiring.progressLogStarts.push(start);
  return {
    path: progressLogPath(start.instanceId, start.runId),
    appendEvent() {},
    finish() {},
  };
}
export function cleanupOldProgressLogs() {}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { url: "stub:pi-coding-agent", shortCircuit: true };
    }
    if (specifier === "typebox") {
      return { url: "stub:typebox", shortCircuit: true };
    }
    if (specifier === "@earendil-works/pi-ai") {
      return { url: "stub:pi-ai", shortCircuit: true };
    }
    if (
      specifier === "./run.ts" &&
      typeof context.parentURL === "string" &&
      (context.parentURL.endsWith("/background.ts") ||
        context.parentURL.endsWith("/background-launch.ts"))
    ) {
      return { url: "stub:subagent-run", shortCircuit: true };
    }
    if (
      specifier === "./background-herdr.ts" &&
      typeof context.parentURL === "string" &&
      context.parentURL.endsWith("/background.ts")
    ) {
      return { url: "stub:background-herdr", shortCircuit: true };
    }
    if (
      specifier === "./render.ts" &&
      typeof context.parentURL === "string" &&
      context.parentURL.endsWith("/index.ts")
    ) {
      return { url: "stub:subagent-render", shortCircuit: true };
    }
    if (
      specifier === "./background-progress-log.ts" &&
      typeof context.parentURL === "string" &&
      context.parentURL.endsWith("/background-progress-runtime.ts")
    ) {
      return { url: "stub:progress-log", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:pi-coding-agent") {
      return { format: "module", source: STUB_PI, shortCircuit: true };
    }
    if (url === "stub:typebox") {
      return { format: "module", source: STUB_TYPEBOX, shortCircuit: true };
    }
    if (url === "stub:pi-ai") {
      return { format: "module", source: STUB_PI_AI, shortCircuit: true };
    }
    if (url === "stub:subagent-run") {
      return { format: "module", source: STUB_RUN, shortCircuit: true };
    }
    if (url === "stub:background-herdr") {
      return { format: "module", source: STUB_HERDR, shortCircuit: true };
    }
    if (url === "stub:subagent-render") {
      return {
        format: "module",
        source: "export function renderCall() { return {}; }\nexport function renderResult() { return {}; }",
        shortCircuit: true,
      };
    }
    if (url === "stub:progress-log") {
      return { format: "module", source: STUB_PROGRESS_LOG, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
  if (ORIGINAL_PROGRAM_STATUS === undefined) {
    delete process.env.PI_PROGRAM_STATUS;
  } else {
    process.env.PI_PROGRAM_STATUS = ORIGINAL_PROGRAM_STATUS;
  }
});

const { registerBackgroundTools } = await import(pathToFileURL(BACKGROUND_MODULE).href);
const { default: registerSubagentExtension } = await import(pathToFileURL(INDEX_MODULE).href);

beforeEach(() => {
  globalThis.__piSubagentWiring.herdrAddress = undefined;
  globalThis.__piSubagentWiring.herdrWarn = undefined;
  globalThis.__piSubagentWiring.herdrInstanceId = undefined;
  globalThis.__piSubagentWiring.progressLogStarts.length = 0;
});

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  contextTokens: 0,
  turns: 0,
};

function makeChildResult(agent, task, text) {
  return {
    agent,
    agentSource: "user",
    task,
    exitCode: 0,
    messages: [{ role: "assistant", content: [{ type: "text", text }] }],
    stderr: "",
    usage: { ...ZERO_USAGE },
  };
}

function makeFakePi() {
  const tools = new Map();
  const commands = new Map();
  const eventHandlers = new Map();
  const emitted = [];
  const messages = [];
  return {
    tools,
    commands,
    eventHandlers,
    emitted,
    messages,
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    on(eventName, handler) {
      const list = eventHandlers.get(eventName) ?? [];
      list.push(handler);
      eventHandlers.set(eventName, list);
    },
    events: {
      emit(eventName, payload) {
        emitted.push({ eventName, payload });
      },
    },
    sendMessage(message, options) {
      messages.push({ message, options });
    },
  };
}

function makeCtx() {
  const statusCalls = [];
  const notifications = [];
  const ctx = {
    cwd: projectDir,
    model: { provider: "test", id: "model" },
    thinkingLevel: undefined,
    hasUI: false,
    isProjectTrusted: () => true,
    ui: {
      setStatus(key, value) {
        statusCalls.push({ key, value });
      },
      notify(text, level) {
        notifications.push({ text, level });
      },
      confirm: async () => true,
    },
  };
  return { ctx, statusCalls, notifications };
}

function deferredRun(text) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  globalThis.__piSubagentWiring.runHandler = async (...args) => {
    const agentName = args[3];
    const task = args[4];
    await gate;
    return makeChildResult(agentName, task, text);
  };
  return () => release();
}

function progressDeferredRun(events, text) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  globalThis.__piSubagentWiring.runHandler = async (...args) => {
    const agentName = args[3];
    const task = args[4];
    const onProgress = args[11];
    for (const event of events) onProgress?.(event);
    await gate;
    return makeChildResult(agentName, task, text);
  };
  return () => release();
}

function shutdownHandlers(pi) {
  for (const handler of pi.eventHandlers.get("session_shutdown") ?? []) handler();
}

describe("background extension wiring", () => {
  it("registers the three background tools, the /subagents command and lifecycle events", () => {
    const pi = makeFakePi();
    registerBackgroundTools(pi);

    assert.deepEqual([...pi.tools.keys()].sort(), [
      "subagent_cancel",
      "subagent_start",
      "subagent_status",
    ]);
    assert.equal(pi.tools.has("subagent_wait"), false);
    const command = pi.commands.get("subagents");
    assert.ok(command, "expected /subagents to be registered");
    assert.equal(typeof command.handler, "function");
    assert.equal(typeof command.description, "string");
    assert.match(command.description, /background subagent/i);
    for (const eventName of ["session_shutdown", "agent_start", "agent_settled"]) {
      assert.ok(
        (pi.eventHandlers.get(eventName)?.length ?? 0) >= 1,
        `expected a handler for ${eventName}`,
      );
    }
    shutdownHandlers(pi);
  });

  it("/subagents exposes argument completions and describes watch/view/show and run ids", () => {
    const pi = makeFakePi();
    registerBackgroundTools(pi);
    const command = pi.commands.get("subagents");
    assert.ok(command, "expected /subagents to be registered");
    assert.equal(typeof command.getArgumentCompletions, "function");
    assert.match(command.description, /watch\|view\|show/);
    assert.match(command.description, /<runId>/);
    assert.match(command.description, /live viewer/i);
    shutdownHandlers(pi);
  });

  it("/subagents getArgumentCompletions suggests actions and the registered run ids", async () => {
    const pi = makeFakePi();
    registerBackgroundTools(pi);
    const release = deferredRun("run output");
    const { ctx } = makeCtx();
    await pi.tools
      .get("subagent_start")
      .execute("call-1", { agent: "scout", task: "look" }, undefined, undefined, ctx);

    const command = pi.commands.get("subagents");
    assert.deepEqual(
      command.getArgumentCompletions("").map((item) => item.value),
      ["watch", "view", "show", "bg-1"],
    );
    assert.deepEqual(
      command.getArgumentCompletions("watch ").map((item) => item.value),
      ["watch bg-1"],
    );
    assert.equal(command.getArgumentCompletions("bg-404"), null);

    release();
    await delay(0);
    shutdownHandlers(pi);
  });

  it("subagent_start describes automatic follow-up delivery and forbids polling", () => {
    const pi = makeFakePi();
    registerBackgroundTools(pi);
    const description = pi.tools.get("subagent_start").description;

    assert.match(description, /result is delivered automatically as a follow-up message/i);
    assert.match(
      description,
      /after subagent_start, end your turn and read the result from the completion follow-up message/i,
    );
    assert.match(description, /never poll subagent_status/i);
    assert.match(description, /no waiting tool exists/i);
    assert.doesNotMatch(description, /subagent_wait/i);
    assert.equal(description.includes("\u2014"), false, "user-facing description must not use em-dashes");
    shutdownHandlers(pi);
  });

  it("registers the foreground subagent alongside the background tools with no wait entry", () => {
    const pi = makeFakePi();
    registerSubagentExtension(pi);

    assert.deepEqual([...pi.tools.keys()].sort(), [
      "subagent",
      "subagent_cancel",
      "subagent_start",
      "subagent_status",
    ]);
    assert.ok(pi.tools.has("subagent"));
    assert.ok(pi.tools.has("subagent_start"));
    assert.ok(pi.tools.has("subagent_status"));
    assert.ok(pi.tools.has("subagent_cancel"));
    assert.equal(pi.tools.has("subagent_wait"), false);
    shutdownHandlers(pi);
  });

  it("keeps the foreground subagent contract unchanged", async () => {
    const pi = makeFakePi();
    registerSubagentExtension(pi);
    const tool = pi.tools.get("subagent");

    assert.match(
      tool.description,
      /Modes: single \(agent \+ task\), parallel \(tasks array\), chain \(sequential with \{previous\} placeholder\)\./,
    );
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
      "agent",
      "agentScope",
      "chain",
      "confirmProjectAgents",
      "cwd",
      "task",
      "tasks",
    ]);
    assert.deepEqual(Object.keys(tool.parameters.properties.tasks.items.properties).sort(), [
      "agent",
      "cwd",
      "task",
    ]);
    assert.deepEqual(Object.keys(tool.parameters.properties.chain.items.properties).sort(), [
      "agent",
      "cwd",
      "task",
    ]);

    const { ctx } = makeCtx();
    const invalid = await tool.execute("call-1", {}, undefined, undefined, ctx);
    assert.match(invalid.content[0].text, /^Invalid parameters\. Provide exactly one mode\./);
    assert.deepEqual(Object.keys(invalid.details).sort(), [
      "agentScope",
      "mode",
      "projectAgentsDir",
      "results",
    ]);
    assert.equal(invalid.details.mode, "single");
    assert.equal(invalid.details.agentScope, "user");
    assert.equal(invalid.details.projectAgentsDir, null);
    assert.deepEqual(invalid.details.results, []);
    assert.equal("runId" in invalid.details, false);

    const unknown = await tool.execute(
      "call-2",
      { agent: "ghost", task: "look" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /Unknown agent: "ghost"/);
    assert.equal(unknown.details.mode, "single");
    assert.equal(unknown.details.results.length, 1);
    assert.equal(unknown.details.results[0].agent, "ghost");
    assert.equal("runId" in unknown.details, false);
    shutdownHandlers(pi);
  });

  it("subagent_status describes an on-demand check rather than polling", () => {
    const pi = makeFakePi();
    registerBackgroundTools(pi);
    const description = pi.tools.get("subagent_status").description;

    assert.match(description, /on-demand check/i);
    assert.match(description, /not polling/i);
    assert.equal(description.includes("\u2014"), false);
    shutdownHandlers(pi);
  });

  it("invoking /subagents with no runs reports the empty list", async () => {
    const pi = makeFakePi();
    registerBackgroundTools(pi);
    const { ctx, notifications } = makeCtx();

    await pi.commands.get("subagents").handler("", ctx);
    assert.deepEqual(notifications, [
      { text: "No background runs.\nSummary: 0 running, 0 finished.", level: "info" },
    ]);
    shutdownHandlers(pi);
  });

  it("sets footer status on start and finish and delivers the follow-up automatically", async () => {
    const pi = makeFakePi();
    registerBackgroundTools(pi);
    const release = deferredRun("looked around");
    const { ctx, statusCalls } = makeCtx();

    const result = await pi.tools
      .get("subagent_start")
      .execute("call-1", { agent: "scout", task: "look" }, undefined, undefined, ctx);
    assert.equal(result.content[0].text, "Started bg-1 (single).");
    assert.equal(result.details.runId, "bg-1");
    assert.deepEqual(statusCalls.at(-1), {
      key: "subagents",
      value: "subagents: 1 running: scout (writing response)",
    });

    release();
    await delay(0);
    assert.deepEqual(statusCalls.at(-1), { key: "subagents", value: "subagents: 1 done" });
    assert.equal(pi.emitted.filter((entry) => entry.eventName === "subagent:completed").length, 1);
    assert.equal(pi.messages.length, 1);
    assert.equal(pi.messages[0].message.customType, "subagent.background");
    assert.equal(
      pi.messages[0].message.content,
      "Background subagent bg-1 (scout) completed:\n\nlooked around",
    );

    shutdownHandlers(pi);
  });

  it("/subagents lists a completed run and shows its summary or an unknown-id warning", async () => {
    const pi = makeFakePi();
    registerBackgroundTools(pi);
    const release = deferredRun("run output");
    const { ctx } = makeCtx();
    await pi.tools
      .get("subagent_start")
      .execute("call-1", { agent: "scout", task: "look" }, undefined, undefined, ctx);
    release();
    await delay(0);

    const command = pi.commands.get("subagents");
    const list = makeCtx();
    await command.handler("", list.ctx);
    assert.equal(list.notifications.length, 1);
    assert.equal(list.notifications[0].level, "info");
    assert.match(
      list.notifications[0].text,
      /bg-1 \| single \| completed \| agent: scout \| elapsed: \d+s \| failed: 0/,
    );
    assert.match(list.notifications[0].text, /Summary: 0 running, 1 finished\./);

    const one = makeCtx();
    await command.handler("bg-1", one.ctx);
    assert.deepEqual(one.notifications, [{ text: "run output", level: "info" }]);

    const unknown = makeCtx();
    await command.handler("bg-999", unknown.ctx);
    assert.deepEqual(unknown.notifications, [
      {
        text: "Unknown run id: bg-999. Known ids: bg-1. Usage: /subagents, /subagents <runId>, /subagents watch|view|show [runId], /subagents <runId> watch|view|show",
        level: "warning",
      },
    ]);

    shutdownHandlers(pi);
  });

  it("forwards child progress events into footer and /subagents activity output", async () => {
    const pi = makeFakePi();
    registerBackgroundTools(pi);
    const release = progressDeferredRun(
      [{ type: "tool_start", tool: "bash", summary: "bash: sleep 1" }],
      "done",
    );
    const { ctx, statusCalls } = makeCtx();

    const result = await pi.tools
      .get("subagent_start")
      .execute("call-1", { agent: "scout", task: "look" }, undefined, undefined, ctx);
    assert.equal(result.details.runId, "bg-1");
    assert.deepEqual(statusCalls.at(-1), {
      key: "subagents",
      value: "subagents: 1 running: scout (bash: sleep 1)",
    });

    const list = makeCtx();
    await pi.commands.get("subagents").handler("", list.ctx);
    assert.match(
      list.notifications[0].text,
      /bg-1 \| single \| running \| agent: scout \| elapsed: \d+s \| bash: sleep 1/,
    );

    const one = makeCtx();
    await pi.commands.get("subagents").handler("bg-1", one.ctx);
    assert.deepEqual(one.notifications, [
      {
        text: "Run bg-1 still running (single). Activity: bash: sleep 1",
        level: "info",
      },
    ]);

    release();
    await delay(0);
    assert.deepEqual(statusCalls.at(-1), { key: "subagents", value: "subagents: 1 done" });
    shutdownHandlers(pi);
  });

  it("prints the transcript for /subagents watch outside TUI without calling custom", async () => {
    const pi = makeFakePi();
    registerBackgroundTools(pi);
    const release = progressDeferredRun(
      [{ type: "tool_start", tool: "read", summary: "read: src/a.ts" }],
      "done",
    );
    const { ctx } = makeCtx();
    await pi.tools
      .get("subagent_start")
      .execute("call-1", { agent: "scout", task: "look" }, undefined, undefined, ctx);

    const print = makeCtx();
    print.ctx.mode = "print";
    print.ctx.ui.custom = () => {
      throw new Error("custom must not be called in print mode");
    };
    await pi.commands.get("subagents").handler("watch bg-1", print.ctx);
    assert.equal(print.notifications.length, 1);
    assert.equal(print.notifications[0].level, "info");
    assert.match(
      print.notifications[0].text,
      /^bg-1 \| scout \| running \| \d+s \| read: src\/a\.ts/,
    );
    assert.match(print.notifications[0].text, /started/);
    assert.match(print.notifications[0].text, /read: src\/a\.ts/);

    release();
    await delay(0);
    shutdownHandlers(pi);
  });

  it("passes one per-process instanceId to the progress runtime and herdr controller", async () => {
    const pi = makeFakePi();
    registerBackgroundTools(pi);
    const release = deferredRun("instance output");
    const { ctx } = makeCtx();
    await pi.tools
      .get("subagent_start")
      .execute("call-1", { agent: "scout", task: "look" }, undefined, undefined, ctx);

    const instanceId = globalThis.__piSubagentWiring.herdrInstanceId;
    assert.equal(typeof instanceId, "string");
    assert.match(instanceId, /^[a-z0-9]+$/);
    assert.equal(instanceId.startsWith(process.pid.toString(36)), true);

    assert.equal(globalThis.__piSubagentWiring.progressLogStarts.length, 1);
    const start = globalThis.__piSubagentWiring.progressLogStarts[0];
    assert.equal(start.instanceId, instanceId);
    assert.equal(start.runId, "bg-1");

    release();
    await delay(0);
    shutdownHandlers(pi);
  });

  it("records the herdr mirror address and shows the hint in /subagents output", async () => {
    globalThis.__piSubagentWiring.herdrAddress = "t42";
    const pi = makeFakePi();
    registerBackgroundTools(pi);
    const release = deferredRun("mirrored output");
    const { ctx } = makeCtx();
    await pi.tools
      .get("subagent_start")
      .execute("call-1", { agent: "scout", task: "look" }, undefined, undefined, ctx);

    const list = makeCtx();
    await pi.commands.get("subagents").handler("", list.ctx);
    assert.match(
      list.notifications[0].text,
      /bg-1 \| single \| running \| agent: scout \| elapsed: \d+s \| writing response \| herdr: t42 \(hc attach t42\)/,
    );

    const one = makeCtx();
    await pi.commands.get("subagents").handler("bg-1", one.ctx);
    assert.deepEqual(one.notifications, [
      {
        text: "Run bg-1 still running (single). Activity: writing response | herdr: t42 (hc attach t42)",
        level: "info",
      },
    ]);

    release();
    await delay(0);
    const done = makeCtx();
    await pi.commands.get("subagents").handler("bg-1", done.ctx);
    assert.deepEqual(done.notifications, [
      { text: "mirrored output | herdr: t42 (hc attach t42)", level: "info" },
    ]);
    shutdownHandlers(pi);
  });
});
