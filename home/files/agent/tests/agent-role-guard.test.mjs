// Wiring tests for the agent-role-guard extension's security-reviewer branch.
//
// Loads the real extensions/agent-role-guard.ts with a stubbed
// "@earendil-works/pi-coding-agent" module and a fake pi runtime, capturing the
// registered tool_call handler and invoking it with fake events. This proves
// the extension actually routes a security-reviewer child through the real
// read-only allow-list, not just that the pure helper function works.
//
// Run with:  node --test tests/*.test.mjs
// The production module is TypeScript; Node 24 imports it directly via type
// stripping. Imports are resolved through agent-root.mjs so the tests work from
// both the repository and the deployed ~/.pi/agent symlinks.

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const GUARD_MARKER = path.join("extensions", "agent-role-guard.ts");
const AGENT_ROOT = resolveAgentRoot([GUARD_MARKER]);
const GUARD_URL = pathToFileURL(path.join(AGENT_ROOT, GUARD_MARKER)).href;

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const PI_STUB_URL =
  "data:text/javascript," +
  encodeURIComponent(
    "export function isToolCallEventType(toolName, event) { return event != null && event.toolName === toolName; }\n",
  );

// Stub only the real pi package; everything else (including the extension's
// relative ./lib/*.ts imports) resolves normally.
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === PI_PACKAGE) {
      return { url: PI_STUB_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

after(() => hook.deregister());

const ORIGINAL_ROLE = process.env.PI_AGENT_ROLE;
const ORIGINAL_GUARD = process.env.PI_ROLE_GUARD;

let importCounter = 0;

function restoreEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * Import a fresh copy of the extension with PI_AGENT_ROLE set, call its default
 * export with a fake pi runtime, and restore the environment before returning.
 * The query string cache-busts the module because the role is read at load.
 */
async function loadGuard(role, { guardFlag } = {}) {
  const prevRole = process.env.PI_AGENT_ROLE;
  const prevGuard = process.env.PI_ROLE_GUARD;
  try {
    if (role === undefined) delete process.env.PI_AGENT_ROLE;
    else process.env.PI_AGENT_ROLE = role;
    if (guardFlag === undefined) delete process.env.PI_ROLE_GUARD;
    else process.env.PI_ROLE_GUARD = guardFlag;

    const mod = await import(`${GUARD_URL}?load=${++importCounter}`);
    const handlers = [];
    const pi = {
      on(eventName, handler) {
        handlers.push({ eventName, handler });
      },
    };
    mod.default(pi);

    const toolCall = handlers.find((h) => h.eventName === "tool_call")?.handler;
    return { handlers, toolCall };
  } finally {
    restoreEnv("PI_AGENT_ROLE", prevRole);
    restoreEnv("PI_ROLE_GUARD", prevGuard);
  }
}

function toolEvent(toolName, input = {}) {
  return { type: "tool_call", toolName, input };
}

function assertBlockedWithRole(result, label) {
  assert.ok(result && typeof result === "object", `${label}: expected a block result object`);
  assert.equal(result.block, true, `${label}: expected block === true`);
  assert.equal(typeof result.reason, "string", `${label}: expected a string reason`);
  assert.match(
    result.reason,
    /security-reviewer/i,
    `${label}: expected reason to name the security-reviewer role, got: ${result.reason}`,
  );
}

function assertNotBlocked(result, label) {
  assert.ok(
    result === undefined || result === null || result.block !== true,
    `${label}: expected no block, got: ${JSON.stringify(result)}`,
  );
}

describe("agent-role-guard extension wiring (security-reviewer)", () => {
  it("registers a tool_call handler when PI_AGENT_ROLE is security-reviewer", async () => {
    const { handlers, toolCall } = await loadGuard("security-reviewer");
    assert.equal(
      handlers.filter((h) => h.eventName === "tool_call").length,
      1,
      "expected exactly one tool_call handler",
    );
    assert.equal(typeof toolCall, "function", "expected a callable tool_call handler");
  });

  it("blocks bash, write, edit, unknown tools and mixed-case tool names", async () => {
    const { toolCall } = await loadGuard("security-reviewer");
    assert.equal(typeof toolCall, "function");

    const cases = [
      ["bash", { command: "git status" }],
      ["write", { path: "src/app.ts", content: "x" }],
      ["edit", { path: "src/app.ts", oldText: "a", newText: "b" }],
      ["subagent", { agent: "builder", task: "do something" }],
      ["glob", { pattern: "**/*.ts" }],
      ["web_search", { query: "x" }],
      ["future_tool_v9", { path: "src/a.ts" }],
      ["Read", { path: "src/app.ts" }],
      ["BASH", { command: "ls" }],
      ["Write", { path: "src/app.ts" }],
      ["Edit", { path: "src/app.ts" }],
      ["Grep", { pattern: "x", path: "src" }],
      ["Find", { pattern: "*.ts", path: "." }],
      ["Ls", { path: "." }],
      [" read", { path: "src/app.ts" }],
    ];

    for (const [toolName, input] of cases) {
      const result = await toolCall(toolEvent(toolName, input));
      assertBlockedWithRole(result, `tool ${JSON.stringify(toolName)}`);
    }
  });

  it("allows read, grep, find and ls through the read-only allow-list", async () => {
    const { toolCall } = await loadGuard("security-reviewer");
    assert.equal(typeof toolCall, "function");

    const cases = [
      ["read", { path: "src/app.ts" }],
      ["read", { path: "home/files/agent/extensions/lib/security-guard.ts" }],
      ["read", { path: "/etc/passwd" }],
      ["grep", { pattern: "token", path: "src" }],
      ["find", { pattern: "*.ts", path: "." }],
      ["ls", { path: "." }],
      ["read", {}],
      ["grep", {}],
      ["find", {}],
      ["ls", {}],
    ];

    for (const [toolName, input] of cases) {
      const result = await toolCall(toolEvent(toolName, input));
      assertNotBlocked(result, `tool ${toolName} with ${JSON.stringify(input)}`);
    }
  });

  it("does not block a harmless-looking read path for security-reviewer", async () => {
    const { toolCall } = await loadGuard("security-reviewer");
    assert.equal(typeof toolCall, "function");

    for (const target of [
      "README.md",
      "src/index.ts",
      "package.json",
      "home/files/agent/extensions/lib/test-content.ts",
    ]) {
      const result = await toolCall(toolEvent("read", { path: target }));
      assertNotBlocked(result, `read ${target}`);
    }
  });

  it("is inactive and never blocks for an unknown role", async () => {
    for (const role of ["unknown-role", "reviewer", ""]) {
      const { handlers, toolCall } = await loadGuard(role, { guardFlag: undefined });
      const toolCallHandlers = handlers.filter((h) => h.eventName === "tool_call");
      if (toolCallHandlers.length > 0) {
        // If an implementation ever registers a no-op guard, it still must not
        // block any tool call for an unrecognised role.
        for (const [toolName, input] of [
          ["bash", { command: "rm -rf /" }],
          ["write", { path: "src/app.ts", content: "x" }],
          ["read", { path: "src/app.ts" }],
        ]) {
          const result = await toolCall(toolEvent(toolName, input));
          assertNotBlocked(result, `role ${JSON.stringify(role)} tool ${toolName}`);
        }
      }
      assert.equal(
        toolCallHandlers.length,
        0,
        `expected no tool_call handler registered for inactive role ${JSON.stringify(role)}`,
      );
    }
  });

  it("restores PI_AGENT_ROLE and PI_ROLE_GUARD in the environment after loading", async () => {
    const roleBefore = process.env.PI_AGENT_ROLE;
    const guardBefore = process.env.PI_ROLE_GUARD;
    await loadGuard("security-reviewer");
    assert.equal(process.env.PI_AGENT_ROLE, roleBefore);
    assert.equal(process.env.PI_ROLE_GUARD, guardBefore);
    assert.equal(process.env.PI_AGENT_ROLE, ORIGINAL_ROLE);
    assert.equal(process.env.PI_ROLE_GUARD, ORIGINAL_GUARD);
  });
});
