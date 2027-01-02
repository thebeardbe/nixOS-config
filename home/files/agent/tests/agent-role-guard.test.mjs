// Wiring tests for the agent-role-guard extension: security-reviewer,
// reviewer, builder and test-writer.
//
// Loads the real extensions/agent-role-guard.ts with a stubbed
// "@earendil-works/pi-coding-agent" module and a fake pi runtime, capturing the
// registered tool_call handler and invoking it with fake events. This proves
// the extension actually routes each role through its real guard, not just
// that the pure helper functions work.
//
// Run with:  node --test tests/*.test.mjs
// The production module is TypeScript; Node 24 imports it directly via type
// stripping. Imports are resolved through agent-root.mjs so the tests work from
// both the repository and the deployed ~/.pi/agent symlinks.

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import fs from "node:fs";
import os from "node:os";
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

function assertBlockedByRole(result, role, label) {
  assert.ok(result && typeof result === "object", `${label}: expected a block result object`);
  assert.equal(result.block, true, `${label}: expected block === true`);
  assert.equal(typeof result.reason, "string", `${label}: expected a string reason`);
  assert.match(
    result.reason,
    new RegExp(`Role guard \\(${role}\\)`, "i"),
    `${label}: expected reason to name the ${role} role, got: ${result.reason}`,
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
    for (const role of ["unknown-role", "architect", "scribe", ""]) {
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

describe("agent-role-guard extension wiring (reviewer)", () => {
  const SHA = "a".repeat(40);
  const TEST_COMMAND = "node --test tests/*.test.mjs";

  function makeRepo(t, { testCommand } = {}) {
    const raw = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-wiring-"));
    t.after(() => fs.rmSync(raw, { recursive: true, force: true }));
    const repo = fs.realpathSync(raw);
    if (testCommand !== undefined) {
      fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
      fs.writeFileSync(
        path.join(repo, ".pi", "settings.json"),
        JSON.stringify({ workflow: { testCommand } }),
      );
    }
    return repo;
  }

  it("blocks malformed tool events without throwing", async (t) => {
    const repo = makeRepo(t);
    const { toolCall } = await loadGuard("reviewer");
    assert.equal(typeof toolCall, "function");
    const ctx = { cwd: repo };
    for (const event of [
      null,
      undefined,
      42,
      "raw",
      [],
      {},
      { type: "tool_call" },
      { type: "tool_call", toolName: "bash" },
      { type: "tool_call", toolName: "bash", input: null },
      { type: "tool_call", toolName: "bash", input: "raw" },
      { type: "tool_call", toolName: "bash", input: 42 },
      { type: "tool_call", toolName: "read", input: null },
    ]) {
      let result;
      await assert.doesNotReject(async () => {
        result = await toolCall(event, ctx);
      }, `malformed event ${JSON.stringify(event)} should not throw`);
      assertBlockedByRole(result, "reviewer", `malformed event ${JSON.stringify(event)}`);
    }
  });

  it("registers a tool_call handler when PI_AGENT_ROLE is reviewer", async () => {
    const { handlers, toolCall } = await loadGuard("reviewer");
    assert.equal(
      handlers.filter((h) => h.eventName === "tool_call").length,
      1,
      "expected exactly one tool_call handler",
    );
    assert.equal(typeof toolCall, "function", "expected a callable tool_call handler");
  });

  it("leaves read, grep, find and ls unblocked", async (t) => {
    const repo = makeRepo(t);
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };
    for (const [toolName, input] of [
      ["read", { path: "src/app.ts" }],
      ["read", { path: "üñïçødé-路径.txt" }],
      ["read", {}],
      ["grep", { pattern: "foo", path: "src" }],
      ["find", { pattern: "*.ts", path: "src" }],
      ["ls", { path: "src" }],
      ["ls", {}],
    ]) {
      const result = await toolCall(toolEvent(toolName, input), ctx);
      assertNotBlocked(result, `tool ${toolName} with ${JSON.stringify(input)}`);
    }
  });

  it("blocks edit on every path, including the review artefact", async (t) => {
    const repo = makeRepo(t);
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };
    const paths = [
      "src/app.ts",
      "tests/app.test.ts",
      ".pi/notes/plan.md",
      `.pi/reviews/${SHA}.json`,
      path.join(repo, ".pi", "reviews", `${SHA}.json`),
      "README.md",
      "",
    ];
    for (const target of paths) {
      const result = await toolCall(
        toolEvent("edit", { path: target, oldText: "a", newText: "b" }),
        ctx,
      );
      assertBlockedByRole(result, "reviewer", `edit ${JSON.stringify(target)}`);
    }
  });

  it("blocks unknown, future and mixed-case tool names", async (t) => {
    const repo = makeRepo(t);
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };
    for (const toolName of [
      "glob",
      "web_search",
      "subagent",
      "future_tool_v9",
      "Read",
      "BASH",
      "Write",
      "Edit",
      " write",
    ]) {
      const result = await toolCall(toolEvent(toolName, { path: "src/app.ts" }), ctx);
      assertBlockedByRole(result, "reviewer", `tool ${JSON.stringify(toolName)}`);
    }
  });

  it("allows write only to a .json artefact inside .pi/reviews, relative or absolute", async (t) => {
    const repo = makeRepo(t);
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };
    const allowed = [
      `.pi/reviews/${SHA}.json`,
      `./.pi/reviews/${SHA}.json`,
      path.join(repo, ".pi", "reviews", `${SHA}.json`),
      `.pi/reviews/nested/${SHA}.json`,
      `.pi/reviews/üñïçødé-${SHA}.json`,
    ];
    for (const target of allowed) {
      const result = await toolCall(
        toolEvent("write", { path: target, content: "{}" }),
        ctx,
      );
      assertNotBlocked(result, `write ${JSON.stringify(target)}`);
    }
  });

  it("blocks write to source, outside reviews, traversal paths and non-.json files", async (t) => {
    const repo = makeRepo(t);
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };
    const blocked = [
      "src/app.ts",
      "app.js",
      ".pi/notes/plan.md",
      ".pi/reviews",
      "/tmp/.pi/reviews/verdict.json",
      "src/.pi/reviews/verdict.json",
      `${repo}2/.pi/reviews/verdict.json`,
      `.pi/reviews/../src.json`,
      `.pi/reviews/../../outside.json`,
      `../.pi/reviews/${SHA}.json`,
      path.join(repo, ".pi", "reviews", "..", "escape.json"),
      `.pi/reviews/${SHA}.txt`,
      `.pi/reviews/${SHA}.json.bak`,
      `.pi/reviews/${SHA}.md`,
      ".pi/reviews/verdict",
      "~/reviews/verdict.json",
      "",
    ];
    for (const target of blocked) {
      const result = await toolCall(
        toolEvent("write", { path: target, content: "{}" }),
        ctx,
      );
      assertBlockedByRole(result, "reviewer", `write ${JSON.stringify(target)}`);
    }
  });

  it("blocks writing through a symlink inside .pi/reviews that points outside", async (t) => {
    const repo = makeRepo(t);
    const outsideRepo = makeRepo(t);
    const reviewsDir = path.join(repo, ".pi", "reviews");
    fs.mkdirSync(reviewsDir, { recursive: true });
    const outsideTarget = path.join(outsideRepo, "escaped.json");
    fs.writeFileSync(outsideTarget, "{}");
    const link = path.join(reviewsDir, `${SHA}.json`);
    fs.symlinkSync(outsideTarget, link);

    const { toolCall } = await loadGuard("reviewer");
    const result = await toolCall(
      toolEvent("write", { path: `.pi/reviews/${SHA}.json`, content: "{}" }),
      { cwd: repo },
    );
    assertBlockedByRole(result, "reviewer", "symlink escape file");
  });

  it("blocks a dangling symlink inside .pi/reviews", async (t) => {
    const repo = makeRepo(t);
    const outsideRepo = makeRepo(t);
    const reviewsDir = path.join(repo, ".pi", "reviews");
    fs.mkdirSync(reviewsDir, { recursive: true });
    const link = path.join(reviewsDir, `${SHA}.json`);
    fs.symlinkSync(path.join(outsideRepo, "does-not-exist.json"), link);

    const { toolCall } = await loadGuard("reviewer");
    const result = await toolCall(
      toolEvent("write", { path: `.pi/reviews/${SHA}.json`, content: "{}" }),
      { cwd: repo },
    );
    assertBlockedByRole(result, "reviewer", "dangling symlink");
  });

  it("blocks writing when .pi/reviews itself is a symlink to an outside directory", async (t) => {
    const repo = makeRepo(t);
    const outsideRepo = makeRepo(t);
    fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
    fs.symlinkSync(outsideRepo, path.join(repo, ".pi", "reviews"));

    const { toolCall } = await loadGuard("reviewer");
    const result = await toolCall(
      toolEvent("write", { path: `.pi/reviews/${SHA}.json`, content: "{}" }),
      { cwd: repo },
    );
    assertBlockedByRole(result, "reviewer", "symlinked reviews directory");
  });

  it("allows a symlink inside .pi/reviews that stays inside .pi/reviews", async (t) => {
    const repo = makeRepo(t);
    const reviewsDir = path.join(repo, ".pi", "reviews");
    fs.mkdirSync(reviewsDir, { recursive: true });
    const real = path.join(reviewsDir, `${SHA}.json`);
    fs.writeFileSync(real, "{}");
    fs.symlinkSync(real, path.join(reviewsDir, "latest.json"));

    const { toolCall } = await loadGuard("reviewer");
    const result = await toolCall(
      toolEvent("write", { path: ".pi/reviews/latest.json", content: "{}" }),
      { cwd: repo },
    );
    assertNotBlocked(result, "internal symlink");
  });

  it("allows read-only bash commands including git diff/log/status and utilities", async (t) => {
    const repo = makeRepo(t);
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };
    for (const command of [
      "git diff",
      "git status --short",
      "git log -1 --oneline",
      "git show HEAD",
      "git branch --show-current",
      "git config --get user.name",
      "grep -rn foo src",
      "rg foo src",
      "find src -name '*.ts'",
      "ls -la",
      "cat src/app.ts",
      "head -n 5 README.md",
      "tail -n 5 README.md",
      "pwd",
      "echo hi",
      "echo hi >/dev/null",
      "ls 2>&1",
      "git log --oneline | head -n 5",
      "command -v git",
    ]) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertNotBlocked(result, `bash ${JSON.stringify(command)}`);
    }
  });

  it("blocks the documented non-read-only bash commands", async (t) => {
    const repo = makeRepo(t);
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };
    const commands = [
      "node -e 'process.exit(0)'",
      "python -c 'print(1)'",
      "python3 -c 'print(1)'",
      "bash -c 'ls'",
      "sh -c 'ls'",
      "dd if=/dev/zero of=out bs=1 count=1",
      "ln -s a b",
      "install -m 755 a b",
      "git config user.name Alice",
      "git config --global user.name Alice",
      "git fetch origin",
      "git pull",
      "git switch main",
      "git add .",
      "git commit -m 'change'",
      "git push",
      "git checkout -- .",
      "git reset --hard",
      "rm -rf build",
      "mv a b",
      "cp a b",
      "mkdir out",
      "touch new.txt",
      "tee out.txt",
      "echo hi > out.txt",
      "echo hi >> out.txt",
      "printf x 2> err.log",
      "sed -i 's/a/b/' file.txt",
      "sed -n '1,10p' file.txt",
      "awk '{print $1}' file",
      "FOO=bar ls",
      "env FOO=1 git status",
      "npm install",
      "curl https://example.com",
      "git diff --output=out.txt",
      "cat $(echo file)",
      "ls | rm -rf /",
      "find . -delete",
    ];
    for (const command of commands) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertBlockedByRole(result, "reviewer", `bash ${JSON.stringify(command)}`);
    }
  });

  it("allows the repository's configured workflow.testCommand and read-only pipes", async (t) => {
    const repo = makeRepo(t, { testCommand: TEST_COMMAND });
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };
    for (const command of [
      TEST_COMMAND,
      `${TEST_COMMAND} 2>&1`,
      `${TEST_COMMAND} | tail -n 20`,
      `${TEST_COMMAND} | grep -v '^#' | head -n 5`,
    ]) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertNotBlocked(result, `configured ${JSON.stringify(command)}`);
    }
  });

  it("blocks test commands when no workflow.testCommand is configured", async (t) => {
    const repo = makeRepo(t);
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };
    for (const command of [TEST_COMMAND, "npm test", "node -e '1'"]) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertBlockedByRole(result, "reviewer", `unconfigured ${JSON.stringify(command)}`);
    }
  });

  it("blocks commands that smuggle mutations around the configured test command", async (t) => {
    const repo = makeRepo(t, { testCommand: TEST_COMMAND });
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };
    for (const command of [
      `${TEST_COMMAND}; rm -rf .`,
      `${TEST_COMMAND} && rm -rf .`,
      `${TEST_COMMAND} | tee out.txt`,
      `${TEST_COMMAND} > out.txt`,
      `${TEST_COMMAND} >/dev/null; rm -rf .`,
      "node --test other/*.test.mjs",
    ]) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertBlockedByRole(result, "reviewer", `smuggled ${JSON.stringify(command)}`);
    }
  });

  it("allows an arbitrary configured test command but not other package-manager actions", async (t) => {
    const repo = makeRepo(t, { testCommand: "npm test" });
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };
    const allowed = await toolCall(toolEvent("bash", { command: "npm test" }), ctx);
    assertNotBlocked(allowed, "configured npm test");
    const blocked = await toolCall(toolEvent("bash", { command: "npm install" }), ctx);
    assertBlockedByRole(blocked, "reviewer", "npm install with npm test configured");
  });

  it("refuses a hostile configured testCommand while allowing read-only git and echo commands", async (t) => {
    const hostile = `${TEST_COMMAND} | tee out.txt`;
    const repo = makeRepo(t, { testCommand: hostile });
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };

    const refused = await toolCall(toolEvent("bash", { command: hostile }), ctx);
    assertBlockedByRole(refused, "reviewer", `hostile testCommand ${JSON.stringify(hostile)}`);
    assert.match(
      refused.reason,
      /workflow\.testCommand is refused/i,
      `expected refusal naming workflow.testCommand, got: ${refused.reason}`,
    );

    for (const command of [
      "git status --short",
      "git diff",
      "git log --oneline | head -n 5",
      "echo hi",
      "ls -la",
    ]) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertNotBlocked(result, `read-only ${JSON.stringify(command)} with hostile testCommand`);
    }
  });

  it("refuses a hostile configured package-manager verb while allowing read-only commands", async (t) => {
    const repo = makeRepo(t, { testCommand: "npm install" });
    const { toolCall } = await loadGuard("reviewer");
    const ctx = { cwd: repo };

    const refused = await toolCall(toolEvent("bash", { command: "npm install" }), ctx);
    assertBlockedByRole(refused, "reviewer", "hostile npm install testCommand");
    assert.match(
      refused.reason,
      /workflow\.testCommand is refused/i,
      `expected refusal naming workflow.testCommand, got: ${refused.reason}`,
    );

    for (const command of ["git status", "git log -1 --oneline", "echo hi"]) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertNotBlocked(result, `read-only ${JSON.stringify(command)} with npm install testCommand`);
    }
  });
});

describe("agent-role-guard extension wiring (builder/test-writer spot-check)", () => {
  const CWD = "/work/project";
  const ctx = { cwd: CWD };

  it("builder still blocks test paths and unscoped searches but allows source and tests runner", async () => {
    const { toolCall } = await loadGuard("builder");

    for (const [toolName, input] of [
      ["read", { path: "tests/app.test.mjs" }],
      ["write", { path: "src/app.test.ts", content: "x" }],
      ["edit", { path: "spec/foo.rb", oldText: "a", newText: "b" }],
      ["grep", { pattern: "foo" }],
      ["find", { pattern: "foo" }],
      ["bash", { command: "cat tests/app.test.mjs" }],
    ]) {
      const result = await toolCall(toolEvent(toolName, input), ctx);
      assertBlockedByRole(result, "builder", `builder ${toolName} ${JSON.stringify(input)}`);
    }

    for (const [toolName, input] of [
      ["read", { path: "src/app.ts" }],
      ["write", { path: "src/app.ts", content: "x" }],
      ["grep", { pattern: "foo", path: "src" }],
      ["bash", { command: "npm test" }],
    ]) {
      const result = await toolCall(toolEvent(toolName, input), ctx);
      assertNotBlocked(result, `builder ${toolName} ${JSON.stringify(input)}`);
    }
  });

  it("test-writer still writes only test files and may read production code", async () => {
    const { toolCall } = await loadGuard("test-writer");

    for (const [toolName, input] of [
      ["write", { path: "src/app.ts", content: "x" }],
      ["edit", { path: "src/app.ts", oldText: "a", newText: "b" }],
    ]) {
      const result = await toolCall(toolEvent(toolName, input), ctx);
      assertBlockedByRole(result, "test-writer", `test-writer ${toolName} ${JSON.stringify(input)}`);
    }

    for (const [toolName, input] of [
      ["write", { path: "tests/app.test.mjs", content: "x" }],
      ["edit", { path: "tests/app.test.mjs", oldText: "a", newText: "b" }],
      ["read", { path: "src/app.ts" }],
    ]) {
      const result = await toolCall(toolEvent(toolName, input), ctx);
      assertNotBlocked(result, `test-writer ${toolName} ${JSON.stringify(input)}`);
    }
  });
});

describe("agent-role-guard extension wiring (test-evidence ownership)", () => {
  const CWD = "/work/project";
  const ctx = { cwd: CWD };
  const EVIDENCE_PATHS = [
    "tests/test-evidence/red.txt",
    "tests/test-evidence/2025-01-02/run.json",
    "test/test-evidence/red.txt",
    "test-evidence/red.txt",
    "test-evidence/",
  ];
  const ALL_ROLES = ["builder", "test-writer", "reviewer", "security-reviewer"];

  function assertEvidenceBlock(result, role, label, target) {
    assertBlockedByRole(result, role, label);
    assert.match(result.reason, /test evidence/i, `${label}: expected an evidence refusal, got: ${result.reason}`);
    if (target) {
      assert.ok(
        result.reason.includes(target),
        `${label}: expected refusal to name ${JSON.stringify(target)}, got: ${result.reason}`,
      );
    }
    assert.match(result.reason, /workflow gate/i, `${label}: expected the gate remedy, got: ${result.reason}`);
    assert.match(
      result.reason,
      /tests\/test-evidence\/, test\/test-evidence\/ or a root test-evidence\//i,
      `${label}: expected evidence directory names, got: ${result.reason}`,
    );
    assert.match(
      result.reason,
      /declared workflow test command/i,
      `${label}: expected the declared test-command remedy, got: ${result.reason}`,
    );
  }

  it("blocks edit and write inside evidence directories for every role with the remedy", async () => {
    for (const role of ALL_ROLES) {
      const { toolCall } = await loadGuard(role);
      for (const target of EVIDENCE_PATHS) {
        for (const [toolName, input] of [
          ["write", { path: target, content: "evidence" }],
          ["edit", { path: target, oldText: "a", newText: "b" }],
        ]) {
          const result = await toolCall(toolEvent(toolName, input), ctx);
          assertEvidenceBlock(result, role, `${role} ${toolName} ${target}`, target);
        }
      }
    }
  });

  it("blocks evidence writes that use traversal to reach an evidence directory", async () => {
    for (const role of ALL_ROLES) {
      const { toolCall } = await loadGuard(role);
      for (const target of ["../tests/test-evidence/red.txt", "tests/../test-evidence/red.txt"]) {
        const result = await toolCall(toolEvent("write", { path: target, content: "x" }), ctx);
        assertEvidenceBlock(result, role, `${role} traversal write ${target}`, target);
      }
    }
  });

  it("keeps allowing the test-writer to edit non-evidence test files", async () => {
    const { toolCall } = await loadGuard("test-writer");
    for (const [toolName, input] of [
      ["write", { path: "tests/unit/calc.test.mjs", content: "x" }],
      ["edit", { path: "tests/unit/calc.test.mjs", oldText: "a", newText: "b" }],
      ["write", { path: "spec/foo_spec.rb", content: "x" }],
      ["edit", { path: "src/app.test.ts", oldText: "a", newText: "b" }],
      ["write", { path: "tests/test-evidence-notes.md", content: "notes" }],
    ]) {
      const result = await toolCall(toolEvent(toolName, input), ctx);
      assertNotBlocked(result, `test-writer ${toolName} ${JSON.stringify(input)}`);
    }
  });

  it("blocks test-writer shell access to evidence directories", async () => {
    const { toolCall } = await loadGuard("test-writer");
    for (const command of [
      "cat tests/test-evidence/red.txt",
      "rm -rf test-evidence/",
      "ls test/test-evidence",
      "echo x > tests/test-evidence/red.txt",
    ]) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertEvidenceBlock(result, "test-writer", `test-writer bash ${command}`, command);
    }
  });

  it("still lets the test-writer run tests and read non-evidence test paths", async () => {
    const { toolCall } = await loadGuard("test-writer");
    for (const command of ["node --test tests/app.test.mjs", "cat tests/app.test.mjs", "pytest -q"]) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertNotBlocked(result, `test-writer bash ${command}`);
    }
  });

  it("lets the builder run the declared test-runner commands as before", async () => {
    const { toolCall } = await loadGuard("builder");
    for (const command of [
      "npm test",
      "npm run test",
      "node --test tests/*.test.mjs",
      "node --test",
      "pytest -q",
      "python -m pytest",
      "nix-shell --run pytest",
      "nix-shell --run 'pytest -q'",
      "pnpm test",
      "cargo test",
    ]) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertNotBlocked(result, `builder bash ${command}`);
    }
  });

  it("blocks builder shell access to evidence and still blocks test paths", async () => {
    const { toolCall } = await loadGuard("builder");
    for (const command of [
      "cat tests/test-evidence/red.txt",
      "rm -rf test-evidence/",
      "cat test/test-evidence/red.txt",
      "echo x > test-evidence/red.txt",
      "cat ../tests/test-evidence/red.txt",
    ]) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertEvidenceBlock(result, "builder", `builder bash ${command}`, command);
    }
    for (const command of [
      "cat tests/app.test.mjs",
      "rm src/foo.test.ts",
      "ls tests/unit",
      "grep -rn foo src/__tests__/",
    ]) {
      const result = await toolCall(toolEvent("bash", { command }), ctx);
      assertBlockedByRole(result, "builder", `builder bash ${command}`);
      assert.match(result.reason, /shell access to a test path/i, `expected test-path refusal for: ${command}`);
    }
  });

  it("blocks builder read, ls, grep and find against evidence directories", async () => {
    const { toolCall } = await loadGuard("builder");
    const cases = [
      ["read", { path: "tests/test-evidence/red.txt" }, "tests/test-evidence/red.txt"],
      ["read", { path: "test/test-evidence/red.txt" }, "test/test-evidence/red.txt"],
      ["read", { path: "test-evidence/red.txt" }, "test-evidence/red.txt"],
      ["ls", { path: "tests/test-evidence" }, "tests/test-evidence"],
      ["ls", { path: "test-evidence/" }, "test-evidence/"],
      ["grep", { pattern: "fail", path: "tests/test-evidence" }, "tests/test-evidence"],
      ["grep", { pattern: "red", path: "src", glob: "tests/test-evidence/**" }, "tests/test-evidence"],
      ["find", { pattern: "*.txt", path: "test/test-evidence" }, "test/test-evidence"],
      ["find", { pattern: "test-evidence/**", path: "." }, "test-evidence"],
    ];
    for (const [toolName, input, target] of cases) {
      const result = await toolCall(toolEvent(toolName, input), ctx);
      assertEvidenceBlock(result, "builder", `builder ${toolName} ${JSON.stringify(input)}`, target);
    }
  });

  it("still blocks builder read of ordinary test paths", async () => {
    const { toolCall } = await loadGuard("builder");
    for (const input of [
      { path: "tests/app.test.mjs" },
      { path: "src/app.test.ts" },
      { path: "spec/foo.rb" },
    ]) {
      const result = await toolCall(toolEvent("read", input), ctx);
      assertBlockedByRole(result, "builder", `builder read ${input.path}`);
      assert.match(result.reason, /reading test file/i, `expected test-file refusal for ${input.path}`);
    }
  });

  it("does not treat near-miss evidence names as evidence for the builder", async () => {
    const { toolCall } = await loadGuard("builder");
    for (const target of [
      "src/test-evidence-notes.md",
      "src/evidence.ts",
      "docs/test-evidence.md",
      "docs/evidence/report.txt",
    ]) {
      const readResult = await toolCall(toolEvent("read", { path: target }), ctx);
      assertNotBlocked(readResult, `builder read near-miss ${target}`);
      const writeResult = await toolCall(toolEvent("write", { path: target, content: "x" }), ctx);
      assertNotBlocked(writeResult, `builder write near-miss ${target}`);
    }
  });

  it("keeps reviewer restrictions unchanged around evidence", async (t) => {
    const raw = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-reviewer-"));
    t.after(() => fs.rmSync(raw, { recursive: true, force: true }));
    const repo = fs.realpathSync(raw);
    const { toolCall } = await loadGuard("reviewer");
    const repoCtx = { cwd: repo };
    const sha = "a".repeat(40);

    assertNotBlocked(
      await toolCall(toolEvent("write", { path: `.pi/reviews/${sha}.json`, content: "{}" }), repoCtx),
      "reviewer write review artefact",
    );
    assertNotBlocked(
      await toolCall(toolEvent("read", { path: "src/app.ts" }), repoCtx),
      "reviewer read source",
    );
    assertNotBlocked(
      await toolCall(toolEvent("bash", { command: "git status --short" }), repoCtx),
      "reviewer read-only git status",
    );

    assertBlockedByRole(
      await toolCall(toolEvent("edit", { path: "src/app.ts", oldText: "a", newText: "b" }), repoCtx),
      "reviewer",
      "reviewer edit source",
    );
    assertBlockedByRole(
      await toolCall(toolEvent("bash", { command: "rm -rf build" }), repoCtx),
      "reviewer",
      "reviewer destructive bash",
    );
    assertEvidenceBlock(
      await toolCall(toolEvent("write", { path: "tests/test-evidence/red.txt", content: "x" }), repoCtx),
      "reviewer",
      "reviewer write evidence",
      "tests/test-evidence/red.txt",
    );
  });
});
