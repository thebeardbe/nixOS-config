/**
 * Validation and matching helpers for the reviewer's workflow test command.
 *
 * Pure functions and constants only: no pi runtime imports, no fs, no side
 * effects, and no process.env reads.
 */

import { parseNixTestWrapper, splitCommandWords } from "./reviewer-nix-test-wrapper.ts";

const KNOWN_RUNNERS = new Set([
  "npm", "pnpm", "yarn", "node", "npx", "pytest", "python", "python3",
  "make", "just", "cargo", "go", "bun",
]);
const PACKAGE_MANAGER_SCRIPTS = new Set([
  "test", "tests", "typecheck", "lint", "check", "verify",
]);
const NPX_BINARIES = new Set([
  "vitest", "jest", "mocha", "ava", "tsc", "eslint", "prettier",
]);
const NPX_FORBIDDEN_OPTIONS = new Set([
  "-p", "--package", "-c", "--call", "--node-arg", "--node-args",
  "--fix", "--write",
]);
const MAKE_TARGETS = new Set(["test", "tests", "check", "lint", "typecheck", "verify"]);
const NODE_FORBIDDEN_OPTIONS = new Set([
  "-e", "--eval", "-p", "--print", "--input-type", "--import", "--require", "--loader",
]);
const PYTEST_WRITE_FLAGS = new Set([
  "--cache-clear", "--basetemp", "--junitxml", "--junit-xml", "--resultlog",
  "--result-log", "--html", "--self-contained-html",
]);
const SHELL_METACHARACTER = /[;&|`$()<>\n\r]/;

export function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function stripAllowedRedirects(raw: string): string {
  return raw.replace(/(^|\s)(?:2>&1|[0-9]*>\s*\/dev\/null)(?=\s|$)/g, "$1");
}

function normalizeRelativePath(value: string): string | null {
  if (!value || value.includes("\0") || value.includes("\\")) return null;
  if (value.startsWith("/") || value.startsWith("~") || /^[A-Za-z]:/.test(value)) return null;
  const trimmed = value.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!trimmed) return null;
  const parts = trimmed.split("/");
  if (parts.some((part) => part === "" || part === "..")) return null;
  return trimmed;
}

function isNodeTestPath(value: string): boolean {
  const rel = normalizeRelativePath(value);
  if (!rel) return false;
  const parts = rel.split("/");
  const name = parts[parts.length - 1];
  const underTestDir = parts.slice(0, -1).some((part) => part === "test" || part === "tests");
  const testNamed = /[^/]+\.test\.[^/]+$/.test(name) || /[^/]+_test\.[^/]+$/.test(name);
  return underTestDir || testNamed;
}

function flagBase(token: string): string {
  const eq = token.indexOf("=");
  return eq === -1 ? token : token.slice(0, eq);
}

function validatePackageManager(tokens: string[]): string | null {
  const manager = tokens[0];
  if (tokens.length === 2 && tokens[1] === "test") return null;
  if (manager === "npm" && tokens.length === 2 && tokens[1] === "t") return null;
  if (tokens.length === 3 && tokens[1] === "run" && PACKAGE_MANAGER_SCRIPTS.has(tokens[2])) {
    return null;
  }
  return `${manager} is only allowed as "${manager} test", "${manager} run <script>" ` +
    `(test, tests, typecheck, lint, check, verify)${manager === "npm" ? ', or "npm t"' : ""}`;
}

function validateNode(tokens: string[]): string | null {
  let sawTest = false;
  let i = 1;
  for (; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith("-")) break;
    if (token === "--test") { sawTest = true; continue; }
    if (token === "--experimental-strip-types") continue;
    const base = flagBase(token);
    if (NODE_FORBIDDEN_OPTIONS.has(base)) {
      return `node option "${token}" is not allowed`;
    }
    if (!token.startsWith("--") && (token.startsWith("-e") || token.startsWith("-p"))) {
      return `node option "${token}" is not allowed`;
    }
    return `node option "${token}" is not allowed`;
  }
  if (!sawTest) return "node is only allowed with --test";
  for (; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.startsWith("-")) return `node option "${token}" is not allowed`;
    if (!isNodeTestPath(token)) {
      return `node test path "${token}" must be repo-relative under test/tests or named *.test.* / *_test.*`;
    }
  }
  return null;
}

function validatePytest(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith("-")) {
      if (!normalizeRelativePath(token)) {
        return `pytest path "${token}" must be repo-relative inside the repository`;
      }
      continue;
    }
    if (token === "-q" || token === "-v" || token === "-x") continue;
    if (token === "-k") {
      const pattern = args[++i];
      if (!pattern || pattern.startsWith("-")) return "pytest -k requires a pattern";
      continue;
    }
    if (token === "--maxfail") {
      const value = args[++i];
      if (!value || !/^\d+$/.test(value)) return "pytest --maxfail requires a numeric value";
      continue;
    }
    if (token === "-p") {
      const plugin = args[++i];
      if (plugin !== "no:cacheprovider") return 'pytest -p only allows "no:cacheprovider"';
      continue;
    }
    if (token === "-c" || token === "--config") {
      const config = args[++i];
      if (!config || !normalizeRelativePath(config)) {
        return `pytest ${token} config path must be inside the repository`;
      }
      continue;
    }
    if (token.startsWith("--config=") || token.startsWith("-c=")) {
      const config = token.slice(token.indexOf("=") + 1);
      if (!config || !normalizeRelativePath(config)) {
        return "pytest --config config path must be inside the repository";
      }
      continue;
    }
    if (PYTEST_WRITE_FLAGS.has(flagBase(token))) {
      return `pytest write flag "${token}" is not allowed`;
    }
    return `pytest option "${token}" is not allowed`;
  }
  return null;
}

function validateNpx(tokens: string[]): string | null {
  if (tokens.length < 2) return "npx requires a known test binary";
  const binary = tokens[1];
  if (binary.startsWith("-")) return `npx option "${binary}" is not allowed`;
  if (!NPX_BINARIES.has(binary)) {
    return `npx binary "${binary}" is not one of vitest, jest, mocha, ava, tsc, eslint, prettier`;
  }
  for (const token of tokens.slice(2)) {
    if (!token.startsWith("-")) continue;
    const base = flagBase(token);
    if (
      NPX_FORBIDDEN_OPTIONS.has(base) ||
      (!token.startsWith("--") && (token.startsWith("-p") || token.startsWith("-c")))
    ) {
      return `npx option "${token}" is not allowed`;
    }
  }
  return null;
}

function validateMake(tokens: string[]): string | null {
  const tool = tokens[0];
  const args = tokens.slice(1);
  if (args.includes("-e") || args.includes("--environment-overrides")) {
    return `${tool} environment overrides are not allowed`;
  }
  if (args.some((arg) => arg.includes("="))) {
    return `${tool} variable assignments are not allowed`;
  }
  if (args.length !== 1) {
    return `${tool} requires exactly one target (test, tests, check, lint, typecheck, verify)`;
  }
  if (!MAKE_TARGETS.has(args[0])) {
    return `${tool} target "${args[0]}" is not allowed`;
  }
  return null;
}

function validateTestCommandAtDepth(testCommand: string, depth: number): string | null {
  const raw = testCommand.trim();
  const meta = raw.match(SHELL_METACHARACTER);
  if (meta) {
    const shown = meta[0] === "\n" || meta[0] === "\r" ? "newline" : `"${meta[0]}"`;
    return `workflow.testCommand contains shell metacharacter ${shown}`;
  }
  const command = normalizeWhitespace(raw);
  if (!command) return "workflow.testCommand is empty";
  const tokens = splitCommandWords(raw);
  if (tokens === null) {
    return "workflow.testCommand has an unterminated quote or escape";
  }
  const runner = tokens[0];
  const args = tokens.slice(1);
  if (runner === "nix" || runner === "nix-shell") {
    if (depth > 0) {
      return `nested Nix wrapper "${runner}" is not allowed`;
    }
    if (args.includes("--")) {
      return `workflow.testCommand ${runner} must not contain the "--" separator`;
    }
    const parsed = parseNixTestWrapper(runner, args);
    if ("detail" in parsed) {
      return `workflow.testCommand ${runner} wrapper is invalid: ${parsed.detail}`;
    }
    const innerError = validateTestCommandAtDepth(parsed.inner, depth + 1);
    if (innerError) {
      return `workflow.testCommand ${runner} inner command is invalid: ${innerError}`;
    }
    return null;
  }
  if (!KNOWN_RUNNERS.has(runner)) {
    return `workflow.testCommand runner "${runner}" is not a known test runner`;
  }
  if (args.includes("--")) {
    return `workflow.testCommand ${runner} must not contain the "--" separator`;
  }
  if (runner === "npm" || runner === "pnpm" || runner === "yarn") {
    return validatePackageManager(tokens);
  }
  if (runner === "node") return validateNode(tokens);
  if (runner === "npx") return validateNpx(tokens);
  if (runner === "pytest") return validatePytest(args);
  if (runner === "python" || runner === "python3") {
    if (args[0] !== "-m" || args[1] !== "pytest") {
      return `${runner} is only allowed as "${runner} -m pytest"`;
    }
    return validatePytest(args.slice(2));
  }
  if (runner === "make" || runner === "just") return validateMake(tokens);
  if (runner === "cargo") {
    if (tokens.length === 2 && tokens[1] === "test") return null;
    return 'cargo is only allowed as "cargo test"';
  }
  if (runner === "go") {
    if (tokens.length === 3 && tokens[1] === "test" && tokens[2] === "./...") return null;
    return 'go is only allowed as "go test ./..."';
  }
  if (runner === "bun") {
    if (tokens.length === 2 && tokens[1] === "test") return null;
    if (tokens[1] === "x" || tokens[1] === "run" || tokens[1] === "dlx") {
      return `bun ${tokens[1]} is not allowed`;
    }
    return 'bun is only allowed as "bun test"';
  }
  return null;
}

export function validateTestCommandShape(testCommand: string): string | null {
  return validateTestCommandAtDepth(testCommand, 0);
}

export function malformedTestReason(error: string | null): string | null {
  return error ? `configured workflow.testCommand is refused: ${error}` : null;
}

function sameCommandWords(left: string, right: string): boolean {
  const a = splitCommandWords(left);
  const b = splitCommandWords(right);
  if (a === null || b === null || a.length !== b.length) return false;
  return a.every((word, index) => word === b[index]);
}

export function matchesTestCommand(raw: string, normTest: string): boolean {
  if (!normTest) return false;
  if (normalizeWhitespace(raw) === normTest) return true;
  const stripped = stripAllowedRedirects(raw);
  if (normalizeWhitespace(stripped) === normTest) return true;
  return sameCommandWords(stripped, normTest);
}
