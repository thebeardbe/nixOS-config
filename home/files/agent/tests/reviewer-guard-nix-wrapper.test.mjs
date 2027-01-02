// Reviewer-guard tests for the configured Nix-wrapper test command.
//
// Proves that the reviewer may invoke the exact valid Nix wrapper configured
// as workflow.testCommand (including across single/double quote delimiters),
// that malformed wrapper configurations and other nix commands are refused,
// and that the existing reviewer restrictions remain intact.
//
// Run with:  node --test --experimental-strip-types tests/*.test.mjs
// The production module is TypeScript; it is imported dynamically through
// agent-root.mjs so this works from both the repository and the deployed
// ~/.pi/agent store symlinks.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const MARKER = path.join("extensions", "lib", "reviewer-guard.ts");
const AGENT_ROOT = resolveAgentRoot([MARKER]);

const { reviewerToolBlockReason, resolveReviewerPath } = await import(
  pathToFileURL(path.join(AGENT_ROOT, MARKER)).href
);

const CWD = "/work/project";
const HOME = "/home/reviewer";
const SHA = "a".repeat(40);

function reasonFor(toolName, input, opts = {}) {
  return reviewerToolBlockReason(
    toolName,
    input,
    opts.cwd ?? CWD,
    opts.home ?? HOME,
    opts.testCommand ?? null,
    opts.resolvedWritePath,
  );
}

function assertAllowed(toolName, input, label, opts = {}) {
  const reason = reasonFor(toolName, input, opts);
  assert.equal(reason, null, `${label}: expected allowed, got: ${reason}`);
}

function assertBlocked(toolName, input, label, opts = {}) {
  const reason = reasonFor(toolName, input, opts);
  assert.equal(typeof reason, "string", `${label}: expected a block reason`);
  assert.ok(reason.trim() !== "", `${label}: expected a non-empty block reason`);
  assert.match(reason, /reviewer/i, `${label}: reason should name the reviewer role: ${reason}`);
  return reason;
}

const VALID_WRAPPER_CONFIGS = [
  "nix develop .#ci --command npm test",
  "nix develop .#ci -c node --test tests/x.test.mjs",
  "nix develop .#ci --command node --test --experimental-strip-types home/files/agent/tests/*.test.mjs",
  "nix shell nixpkgs#nodejs --command npm test",
  "nix shell nixpkgs#nodejs nixpkgs#python3 -c pytest -q",
  'nix-shell --run "pytest -q"',
  "nix-shell --command 'npm test'",
  'nix-shell -p nodejs --run "npm test"',
  'nix-shell -p python3 --pure --run "pytest -q"',
  'nix-shell -A ci --run "make test"',
];

const MALFORMED_WRAPPER_CONFIGS = [
  ['nested wrapper', 'nix develop .#ci --command nix-shell --run "pytest -q"'],
  ['nested shell wrapper', 'nix-shell --run "nix develop --command npm test"'],
  ["invalid inner command", 'nix-shell --run "npm install"'],
  ["mutation inner command", "nix develop .#ci --command rm -rf ."],
  ["shell metacharacter", 'nix-shell --run "pytest -q; rm -rf ."'],
  ["unknown option", 'nix-shell --impure --run "pytest -q"'],
  ["missing inner command", "nix develop .#ci --command"],
  ["missing inner shell command", "nix-shell --run"],
  ["missing shell reference", "nix shell --command npm test"],
  ["too many develop references", "nix develop .#a .#b --command npm test"],
  ["missing package", 'nix-shell -p --run "pytest -q"'],
  ["missing attr", 'nix-shell -A --run "pytest -q"'],
  ["bad ref with traversal", "nix develop ../evil --command npm test"],
  ["bad ref leading dash", "nix develop --flake .#ci --command npm test"],
  ["bad ref token", "nix develop .#bad* --command npm test"],
  ["bad package", 'nix-shell -p "bad pkg" --run "pytest -q"'],
  ["bad attr", 'nix-shell -A ../escape --run "pytest -q"'],
  ["double dash outer", "nix develop .#ci -- --command npm test"],
  ["double dash inner", 'nix-shell --run "pytest -- tests"'],
  ["unknown nix subcommand", "nix build --command npm test"],
];

describe("reviewer allows the exact configured Nix-wrapper test command", () => {
  it("allows each valid configured Nix wrapper exactly, padded and normalised", () => {
    for (const testCommand of VALID_WRAPPER_CONFIGS) {
      assertAllowed(
        "bash",
        { command: testCommand },
        `configured wrapper ${JSON.stringify(testCommand)}`,
        { testCommand },
      );
      assertAllowed(
        "bash",
        { command: `  ${testCommand}  ` },
        `padded configured wrapper ${JSON.stringify(testCommand)}`,
        { testCommand },
      );
    }
  });

  it("allows the configured wrapper with safe redirects and read-only pipes", () => {
    for (const testCommand of VALID_WRAPPER_CONFIGS) {
      for (const suffix of [" 2>/dev/null", " 2>&1", " | tail -n 20"]) {
        assertAllowed(
          "bash",
          { command: `${testCommand}${suffix}` },
          `configured wrapper ${JSON.stringify(testCommand)}${suffix}`,
          { testCommand },
        );
      }
    }
  });

  it("matches quoted inner commands across single and double quote delimiters", () => {
    const doubleQuoted = 'nix-shell --run "pytest -q"';
    for (const command of [
      doubleQuoted,
      "nix-shell --run 'pytest -q'",
      "  nix-shell   --run   'pytest -q'  ",
      "nix-shell --run 'pytest -q' 2>/dev/null",
      "nix-shell --run 'pytest -q' | tail -n 5",
    ]) {
      assertAllowed(
        "bash",
        { command },
        `double-configured wrapper invoked as ${JSON.stringify(command)}`,
        { testCommand: doubleQuoted },
      );
    }

    const singleQuoted = "nix-shell --run 'pytest -q'";
    for (const command of [
      singleQuoted,
      'nix-shell --run "pytest -q"',
      'nix-shell --run "pytest -q" 2>&1',
    ]) {
      assertAllowed(
        "bash",
        { command },
        `single-configured wrapper invoked as ${JSON.stringify(command)}`,
        { testCommand: singleQuoted },
      );
    }
  });

  it("matches quoted inner commands for nix develop and nix shell wrappers", () => {
    const develop =
      'nix develop .#ci --command "node --test tests/*.test.mjs"';
    assertAllowed(
      "bash",
      { command: "nix develop .#ci --command 'node --test tests/*.test.mjs'" },
      "nix develop inner quote delimiter differs",
      { testCommand: develop },
    );

    const shell = 'nix shell nixpkgs#nodejs --command "npm test"';
    assertAllowed(
      "bash",
      { command: "nix shell nixpkgs#nodejs --command 'npm test'" },
      "nix shell inner quote delimiter differs",
      { testCommand: shell },
    );
  });

  it("refuses quote-equivalent commands whose inner command differs", () => {
    for (const command of [
      "nix-shell --run 'pytest -x'",
      'nix-shell --run "pytest -x" 2>/dev/null',
      "nix-shell --run 'pytest -q' extra",
      "nix-shell --command 'pytest -q'",
      'nix develop .#ci --command "pytest -q"',
    ]) {
      assertBlocked(
        "bash",
        { command },
        `non-matching wrapper ${JSON.stringify(command)}`,
        { testCommand: 'nix-shell --run "pytest -q"' },
      );
    }
  });
});

describe("reviewer refuses malformed Nix-wrapper configurations", () => {
  it("refuses each malformed configured wrapper when invoked exactly", () => {
    for (const [label, testCommand] of MALFORMED_WRAPPER_CONFIGS) {
      const reason = assertBlocked(
        "bash",
        { command: testCommand },
        `${label}: ${JSON.stringify(testCommand)}`,
        { testCommand },
      );
      assert.match(
        reason,
        /workflow\.testCommand is refused/i,
        `${label}: expected refusal naming workflow.testCommand, got: ${reason}`,
      );
    }
  });

  it("still refuses malformed configured wrappers with a trailing safe redirect", () => {
    for (const [label, testCommand] of MALFORMED_WRAPPER_CONFIGS) {
      const reason = assertBlocked(
        "bash",
        { command: `${testCommand} 2>/dev/null` },
        `${label} with redirect: ${JSON.stringify(testCommand)}`,
        { testCommand },
      );
      assert.match(
        reason,
        /workflow\.testCommand is refused/i,
        `${label}: expected refusal naming workflow.testCommand, got: ${reason}`,
      );
    }
  });

  it("refuses malformed wrapper commands even when a valid wrapper is configured", () => {
    const configured = "nix develop .#ci --command npm test";
    for (const [label, testCommand] of MALFORMED_WRAPPER_CONFIGS) {
      assertBlocked(
        "bash",
        { command: testCommand },
        `configured valid, invoked malformed ${label}: ${JSON.stringify(testCommand)}`,
        { testCommand: configured },
      );
    }
  });
});

describe("reviewer keeps nix and nix-shell off the general read-only allow-list", () => {
  const nixCommands = [
    "nix --version",
    "nix flake show",
    "nix build .#ci",
    "nix develop .#ci --command npm test",
    'nix-shell --run "pytest -q"',
    'nix-shell -p nodejs --run "npm test"',
    "nix-shell",
  ];

  it("blocks nix and nix-shell when no test command is configured", () => {
    for (const command of nixCommands) {
      assertBlocked("bash", { command }, `unconfigured nix command ${JSON.stringify(command)}`);
    }
  });

  it("blocks nix and nix-shell when a non-nix test command is configured", () => {
    for (const command of nixCommands) {
      assertBlocked(
        "bash",
        { command },
        `nix command with npm test configured ${JSON.stringify(command)}`,
        { testCommand: "npm test" },
      );
    }
  });

  it("blocks other nix commands when a valid Nix wrapper is configured", () => {
    const configured = "nix develop .#ci --command npm test";
    for (const command of [
      "nix --version",
      "nix flake show",
      "nix build .#ci",
      "nix run nixpkgs#nodejs --command npm test",
      "nix develop .",
      "nix develop .#ci",
      "nix develop .#ci --command npm install",
      "nix develop .#ci --command pytest -q",
      'nix-shell --run "pytest -q"',
      'nix-shell -p nodejs --run "npm test"',
      'nix-shell --run "nix develop .#ci --command npm test"',
      "nix develop .#ci --command npm test | tee out.txt",
      "nix develop .#ci --command npm test; rm -rf .",
      "nix develop .#ci --command npm test && rm -rf .",
      "nix develop .#ci --command npm test > out.txt",
      "FOO=1 nix develop .#ci --command npm test",
      "env nix develop .#ci --command npm test",
    ]) {
      assertBlocked(
        "bash",
        { command },
        `nix command with valid wrapper configured ${JSON.stringify(command)}`,
        { testCommand: configured },
      );
    }
  });
});

describe("existing reviewer restrictions stay intact with a Nix wrapper configured", () => {
  const configured = "nix develop .#ci --command npm test";

  it("still allows read-only utilities and git inspection", () => {
    for (const command of [
      "git status --short",
      "git diff --stat HEAD~1",
      "git log --oneline | head -n 5",
      "ls -la",
      "cat README.md",
      "grep -rn foo src",
      "rg --files",
      "echo hi",
    ]) {
      assertAllowed(
        "bash",
        { command },
        `read-only ${JSON.stringify(command)} with Nix wrapper configured`,
        { testCommand: configured },
      );
    }
  });

  it("still blocks non-configured test runners and mutating tools", () => {
    for (const command of [
      "node --test tests/x.test.mjs",
      "npm test",
      "npm install",
      "rm -rf build",
      "curl https://example.com",
      "bash -c 'ls'",
      "cat file | tee out.txt",
    ]) {
      assertBlocked(
        "bash",
        { command },
        `blocked ${JSON.stringify(command)} with Nix wrapper configured`,
        { testCommand: configured },
      );
    }
  });

  it("still confines writes to .pi/reviews/*.json and blocks edits", () => {
    assertAllowed(
      "write",
      { path: `.pi/reviews/${SHA}.json`, content: "{}" },
      "verdict write with Nix wrapper configured",
      { testCommand: configured },
    );
    assertBlocked(
      "write",
      { path: `src/app.ts`, content: "x" },
      "source write with Nix wrapper configured",
      { testCommand: configured },
    );
    assertBlocked(
      "write",
      { path: `.pi/reviews/${SHA}.txt`, content: "x" },
      "non-json verdict write with Nix wrapper configured",
      { testCommand: configured },
    );
    assertBlocked(
      "edit",
      { path: "src/app.ts", oldText: "a", newText: "b" },
      "edit with Nix wrapper configured",
      { testCommand: configured },
    );
    assertBlocked(
      "write",
      { path: `.pi/reviews/${SHA}.json`, content: "{}" },
      "resolved write escaping with Nix wrapper configured",
      { testCommand: configured, resolvedWritePath: "/tmp/outside.json" },
    );
  });

  it("still resolves reviewer paths lexically", () => {
    assert.equal(resolveReviewerPath("~/review.json", CWD, HOME), path.join(HOME, "review.json"));
    assert.equal(resolveReviewerPath("rel.json", CWD, HOME), path.join(CWD, "rel.json"));
    assert.equal(resolveReviewerPath("", CWD, HOME), null);
  });
});
