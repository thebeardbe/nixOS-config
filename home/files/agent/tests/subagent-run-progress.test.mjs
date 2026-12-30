// Tests for progress-event forwarding in extensions/subagent/run.ts.
//
// child_process.spawn and prompt.ts are replaced with hermetic stubs so the
// real JSON-line parser and normalized progress callbacks are exercised without
// spawning pi or writing temp prompt files.

import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(path.join("extensions", "subagent", "run.ts"));

globalThis.__runProgressTest = {
  nextChild: undefined,
  spawnCalls: [],
};

const STUB_CP = String.raw`
import { EventEmitter } from "node:events";

export function spawn(command, args, options) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = () => {};
  globalThis.__runProgressTest.spawnCalls.push({
    command,
    args: [...args],
    options,
  });
  const script = globalThis.__runProgressTest.nextChild;
  process.nextTick(() => script(proc));
  return proc;
}
`;

const STUB_PROMPT = `
export async function writeAppendedPrompt() {
  return null;
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "node:child_process" &&
      typeof context.parentURL === "string" &&
      context.parentURL.endsWith("/run.ts")
    ) {
      return { url: "stub:run-child-process", shortCircuit: true };
    }
    if (
      specifier === "./prompt.ts" &&
      typeof context.parentURL === "string" &&
      context.parentURL.endsWith("/run.ts")
    ) {
      return { url: "stub:run-prompt", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:run-child-process") {
      return { format: "module", source: STUB_CP, shortCircuit: true };
    }
    if (url === "stub:run-prompt") {
      return { format: "module", source: STUB_PROMPT, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { runSingleAgent } = await import(
  pathToFileURL(path.join(AGENT_ROOT, "extensions", "subagent", "run.ts")).href
);

const state = globalThis.__runProgressTest;
const agents = [
  {
    name: "scout",
    description: "test scout",
    systemPrompt: "You are scout.",
    source: "user",
  },
];
const makeDetails = (results) => ({
  mode: "single",
  agentScope: "user",
  projectAgentsDir: null,
  results,
});

beforeEach(() => {
  state.nextChild = undefined;
  state.spawnCalls.length = 0;
});

describe("runSingleAgent progress events", () => {
  it("parses streamed JSON lines and emits normalized tool and assistant progress", async () => {
    const startLine = JSON.stringify({
      type: "tool_execution_start",
      toolName: "bash",
      args: { command: "sleep 1" },
    });
    const endLine = JSON.stringify({
      type: "tool_execution_end",
      toolName: "bash",
      isError: false,
      durationMs: 1_234,
      result: { content: [{ type: "text", text: "out\nmore" }] },
    });
    const assistantLine = JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "hello there" }],
        model: "test-model",
        usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 },
      },
    });
    const toolResultLine = JSON.stringify({
      type: "tool_result_end",
      message: { role: "toolResult", content: [{ type: "text", text: "r" }] },
    });
    const payload = `${startLine}\n${endLine}\nnot json\n${assistantLine}\n${toolResultLine}\n`;

    state.nextChild = (proc) => {
      proc.stdout.emit("data", Buffer.from(payload.slice(0, 27)));
      proc.stdout.emit("data", Buffer.from(payload.slice(27)));
      proc.stderr.emit("data", Buffer.from("child warning"));
      proc.emit("close", 0);
    };

    const progress = [];
    const result = await runSingleAgent(
      "/tmp/work",
      {},
      agents,
      "scout",
      "look around",
      undefined,
      undefined,
      undefined,
      undefined,
      makeDetails,
      undefined,
      (event) => progress.push(event),
    );

    assert.deepEqual(progress, [
      { type: "tool_start", tool: "bash", summary: "bash: sleep 1" },
      { type: "tool_end", tool: "bash", ok: true, durationMs: 1_234, text: "out" },
      { type: "assistant_text", text: "hello there" },
    ]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.agent, "scout");
    assert.equal(result.stderr, "child warning");
    assert.equal(result.model, "test-model");
    assert.deepEqual(result.usage, {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      contextTokens: 3,
      turns: 1,
    });
    assert.equal(state.spawnCalls.length, 1);
    assert.equal(state.spawnCalls[0].options.env.PI_AGENT_ROLE, "scout");
    assert.equal(state.spawnCalls[0].args.includes("Task: look around"), true);
    assert.equal(result.messages.length, 2);
  });

  it("uses the 'tool' fallback and omits duration for sparse execution events", async () => {
    const payload = `${JSON.stringify({ type: "tool_execution_end", isError: true })}\n${JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "tool_use" }] },
    })}\n`;

    state.nextChild = (proc) => {
      proc.stdout.emit("data", Buffer.from(payload));
      proc.emit("close", 0);
    };

    const progress = [];
    const result = await runSingleAgent(
      "/tmp/work",
      {},
      agents,
      "scout",
      "look",
      undefined,
      undefined,
      undefined,
      undefined,
      makeDetails,
      undefined,
      (event) => progress.push(event),
    );
    assert.deepEqual(progress, [
      { type: "tool_end", tool: "tool", ok: false, text: "" },
    ]);
    assert.equal(result.exitCode, 0);
  });

  it("does not fail when the optional progress callback is omitted", async () => {
    state.nextChild = (proc) => {
      proc.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { path: "a.ts" } })}\n`,
        ),
      );
      proc.emit("close", 0);
    };
    const result = await runSingleAgent(
      "/tmp/work",
      {},
      agents,
      "scout",
      "look",
      undefined,
      undefined,
      undefined,
      undefined,
      makeDetails,
      undefined,
    );
    assert.equal(result.exitCode, 0);
  });
});
