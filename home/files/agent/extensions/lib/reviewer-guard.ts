/**
 * Shared allow-list decision logic for the reviewer role.
 *
 * Only read, grep, find, ls, bash and write are allowed. Writes are limited to
 * `<cwd>/.pi/reviews/<name>.json`. Shell access is restricted to read-only
 * inspection utilities, read-only git subcommands, and the repository's
 * declared workflow test command.
 *
 * Pure functions only: no pi runtime imports, no fs, no side effects, and no
 * process.env reads.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  malformedTestReason,
  matchesTestCommand,
  normalizeWhitespace,
  validateTestCommandShape,
} from "./reviewer-test-command.ts";
const REVIEWER_ALLOWED_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "write"]);
const READ_ONLY_UTILITIES = new Set([
  "ls", "cat", "head", "tail", "wc", "file", "grep", "rg", "find", "sort",
  "uniq", "cut", "tr", "stat", "pwd", "echo", "printf", "date", "which",
]);
const GIT_READ_SUBCOMMANDS = new Set([
  "status", "diff", "log", "show", "blame", "rev-parse", "ls-files",
  "describe", "shortlog",
]);
const GIT_CONFIG_READ_FLAGS = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l"]);
const GIT_CONFIG_FLAGS = new Set([
  ...GIT_CONFIG_READ_FLAGS, "--local", "--global", "--system", "--worktree",
  "--show-origin", "--show-scope", "--null", "-z", "--name-only", "--includes",
  "--no-includes", "--bool", "--int", "--bool-or-int", "--path",
  "--expiry-date", "--type", "--default", "--fixed-value", "--all",
]);
const GIT_BRANCH_FLAGS = new Set([
  "--show-current", "--list", "-l", "--all", "-a", "--remotes", "-r",
  "--verbose", "-v", "--color", "--no-color", "--no-column", "--sort",
  "--merged", "--no-merged", "--contains", "--no-contains", "--points-at",
  "--format", "--abbrev", "--no-abbrev", "--ignore-case", "-i",
]);
const REVIEWER_REMEDY =
  "The reviewer is read-only for code: report findings and write only the verdict file under <cwd>/.pi/reviews/<sha>.json.";

function blocked(message: string): string {
  return `${message}. ${REVIEWER_REMEDY}`;
}
/** Resolve a reviewer write target against cwd and home, without touching disk. */
export function resolveReviewerPath(target: string, cwd: string, homeDir: string): string | null {
  if (!target || target.trim() === "" || target.includes("\0")) return null;
  const base = cwd && cwd.trim() !== "" ? cwd : "/";
  const home = homeDir && homeDir.trim() !== "" ? homeDir : base;
  if (target === "~") return resolve(home);
  if (target.startsWith("~/")) return resolve(home, target.slice(2));
  if (target.startsWith("~")) return null;
  return isAbsolute(target) ? resolve(target) : resolve(base, target);
}
function flagBase(token: string): string {
  const eq = token.indexOf("=");
  return eq === -1 ? token : token.slice(0, eq);
}
function isUnsafeGitArg(token: string): boolean {
  return (
    token === "--output" || token.startsWith("--output=") || token === "--ext-diff" ||
    token === "--textconv" || token === "--open-files-in-pager" ||
    token.startsWith("--open-files-in-pager=")
  );
}

function validateGitConfig(args: string[]): string | null {
  let hasRead = false;
  for (const token of args) {
    if (!token.startsWith("-")) continue;
    const base = flagBase(token);
    if (!GIT_CONFIG_FLAGS.has(base)) return `git config option "${token}" is not allowed`;
    if (GIT_CONFIG_READ_FLAGS.has(base)) hasRead = true;
  }
  if (!hasRead) return 'only "git config --get" or "git config --list" are allowed';
  return null;
}
function validateGitBranch(args: string[]): string | null {
  let hasListOrCurrent = false;
  let hasList = false;
  let positional = 0;
  for (const token of args) {
    if (!token.startsWith("-")) { positional++; continue; }
    const base = flagBase(token);
    if (!GIT_BRANCH_FLAGS.has(base)) return `git branch option "${token}" is not allowed`;
    if (base === "--list" || base === "-l") { hasListOrCurrent = true; hasList = true; }
    if (base === "--show-current") hasListOrCurrent = true;
  }
  if (!hasListOrCurrent) {
    return 'only "git branch --show-current" or "git branch --list" are allowed';
  }
  if (!hasList && positional > 0) return "git branch --show-current does not take a pattern";
  return null;
}
function validateGit(args: string[]): string | null {
  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (!token.startsWith("-")) break;
    if (["--no-pager", "--no-optional-locks", "--literal-pathspecs"].includes(token)) { i++; continue; }
    if (token === "-C") {
      if (i + 1 >= args.length) return "git -C requires a path";
      i += 2;
      continue;
    }
    if (token.startsWith("-C") && token.length > 2) { i++; continue; }
    if (token === "--git-dir" || token === "--work-tree" || token === "--namespace") {
      if (i + 1 >= args.length) return `git ${token} requires a value`;
      i += 2;
      continue;
    }
    if (/^--(?:git-dir|work-tree|namespace)=/.test(token)) { i++; continue; }
    return `git global option "${token}" is not allowed`;
  }
  const sub = args[i];
  if (!sub) return "git subcommand is missing";
  const rest = args.slice(i + 1);
  const unsafe = "git output or external command options are not allowed";
  if (sub === "config") return validateGitConfig(rest);
  if (sub === "branch") return validateGitBranch(rest);
  if (sub === "stash") {
    if (rest[0] !== "list") return 'only "git stash list" is allowed';
    return rest.some(isUnsafeGitArg) ? unsafe : null;
  }
  if (!GIT_READ_SUBCOMMANDS.has(sub)) return `git subcommand "${sub}" is not allowed`;
  return rest.some(isUnsafeGitArg) ? unsafe : null;
}
function countUniqOperands(args: string[]): number {
  let count = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") { count += args.length - i - 1; break; }
    if (arg.startsWith("-")) {
      if (/^-(?:f|g|s|w)$/.test(arg) || /^--(?:skip-fields|skip-chars|check-chars)$/.test(arg)) i++;
      continue;
    }
    count++;
  }
  return count;
}
function validateUtilityArgs(command: string, args: string[]): string | null {
  if (command === "rg" && args.some((a) => a === "--pre" || a.startsWith("--pre="))) {
    return 'rg option "--pre" is not allowed';
  }
  if (command === "find" && args.some((a) => /^-(?:delete|exec|execdir|ok|okdir|fls|fprint.*)$/.test(a))) {
    return "find actions that delete, execute or write files are not allowed";
  }
  if (command === "sort") {
    const bad = args.some((a) =>
      (a.startsWith("-") && !a.startsWith("--") && a.includes("o")) ||
      a === "--output" || a.startsWith("--output=") ||
      a === "--compress-program" || a.startsWith("--compress-program="),
    );
    if (bad) return "sort output or compress-program options are not allowed";
  }
  if (command === "date" && args.some((a) =>
    a === "--set" || a.startsWith("--set=") || a === "-s" || a.startsWith("-s")
  )) {
    return "date options that set the clock are not allowed";
  }
  if (command === "uniq" && countUniqOperands(args) > 1) {
    return "uniq output operands are not allowed";
  }
  if (command === "file" && args.some((a) =>
    a === "--compile" || (a.startsWith("-") && !a.startsWith("--") && a.includes("C"))
  )) {
    return "file compile mode is not allowed";
  }
  return null;
}

interface TokenizeResult {
  tokens?: string[];
  error?: string;
}
function tokenizeSegment(raw: string): TokenizeResult {
  const tokens: string[] = [];
  let current = "";
  let hasCurrent = false;
  let quote: "" | "'" | '"' = "";
  const push = () => {
    if (!hasCurrent) return;
    tokens.push(current);
    current = "";
    hasCurrent = false;
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      else { current += ch; hasCurrent = true; }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') { quote = ""; continue; }
      if (ch === "\\" && i + 1 < raw.length) { current += raw[++i]; hasCurrent = true; continue; }
      current += ch;
      hasCurrent = true;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; hasCurrent = true; continue; }
    if (ch === "\\") {
      if (i + 1 >= raw.length) return { error: "trailing backslash is not allowed" };
      current += raw[++i];
      hasCurrent = true;
      continue;
    }
    if (/\s/.test(ch)) { push(); continue; }
    if ("|&;()\r\n".includes(ch)) {
      return { error: `shell control operator "${ch}" is not allowed` };
    }
    if (ch === "<") return { error: "input redirection is not allowed" };
    if (ch === ">") {
      push();
      const next = raw[i + 1] ?? "";
      if (next === ">" || next === "|") {
        return { error: "only 2>&1 and >/dev/null redirections are allowed" };
      }
      if (next === "&") {
        const after = raw[i + 2] ?? "";
        const end = i + 3 >= raw.length || /\s/.test(raw[i + 3]);
        if (after === "1" && end && tokens[tokens.length - 1] === "2") {
          tokens.pop();
          i += 2;
          continue;
        }
        return { error: "only 2>&1 and >/dev/null redirections are allowed" };
      }
      let k = i + 1;
      while (k < raw.length && (raw[k] === " " || raw[k] === "\t")) k++;
      let target = "";
      if (raw[k] === "'" || raw[k] === '"') {
        const q = raw[k++];
        while (k < raw.length && raw[k] !== q) {
          if (q === '"' && raw[k] === "\\" && k + 1 < raw.length) {
            target += raw[++k];
            k++;
            continue;
          }
          target += raw[k++];
        }
        if (k >= raw.length || raw[k] !== q) return { error: "unclosed quote in redirection" };
        k++;
      } else {
        while (k < raw.length && !/[\s|&;()<>]/.test(raw[k])) target += raw[k++];
      }
      if (target !== "/dev/null") {
        return { error: `redirection to "${target || "?"}" is not allowed` };
      }
      i = k - 1;
      continue;
    }
    current += ch;
    hasCurrent = true;
  }
  if (quote) return { error: "unclosed quote is not allowed" };
  push();
  return { tokens };
}

interface PipelineResult {
  segments?: string[];
  error?: string;
}
function splitPipeline(command: string): PipelineResult {
  const segments: string[] = [];
  let start = 0;
  let quote: "" | "'" | '"' = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") { i++; continue; }
      if (ch === '"') quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "\\") { i++; continue; }
    if (ch === "|") {
      const prev = command[i - 1] ?? "";
      const next = command[i + 1] ?? "";
      if (prev === "|" || next === "|" || next === "&") continue;
      segments.push(command.slice(start, i));
      start = i + 1;
    }
  }
  if (quote) return { error: "unclosed quote is not allowed" };
  segments.push(command.slice(start));
  return { segments };
}
function validateSegment(raw: string, normTest: string, testShapeError: string | null): string | null {
  if (!raw.trim()) return "empty pipeline segment";
  if (matchesTestCommand(raw, normTest)) return malformedTestReason(testShapeError);
  if (raw.includes("`") || raw.includes("$(") || raw.includes("<(") || raw.includes(">(")) {
    return "command substitution, backticks and process substitution are not allowed";
  }
  const parsed = tokenizeSegment(raw);
  if (parsed.error) return parsed.error;
  const tokens = parsed.tokens ?? [];
  if (tokens.length === 0) return "empty command";
  if (matchesTestCommand(tokens.join(" "), normTest)) return malformedTestReason(testShapeError);
  const first = tokens[0];
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
    return `leading environment assignment "${first}" is not allowed`;
  }
  if (first === "git") return validateGit(tokens.slice(1));
  if (first === "command") {
    if (tokens[1] !== "-v" || tokens.length < 3) return 'only "command -v <name>" is allowed';
    if (tokens.slice(2).some((t) => t.startsWith("-"))) return "command -v options are not allowed";
    return null;
  }
  if (!READ_ONLY_UTILITIES.has(first)) return `command "${first}" is not read-only or not allowed`;
  return validateUtilityArgs(first, tokens.slice(1));
}
function validateBashCommand(command: string, testCommand: string | null | undefined): string | null {
  const cmd = String(command ?? "");
  if (!cmd.trim()) return "empty command";
  const normTest = testCommand ? normalizeWhitespace(testCommand) : "";
  const testShapeError = normTest ? validateTestCommandShape(testCommand ?? "") : null;
  if (normTest && normalizeWhitespace(cmd) === normTest) {
    return malformedTestReason(testShapeError);
  }
  const pipeline = splitPipeline(cmd);
  if (pipeline.error) return pipeline.error;
  for (const segment of pipeline.segments ?? []) {
    const detail = validateSegment(segment, normTest, testShapeError);
    if (detail) return detail;
  }
  return null;
}

/**
 * Returns a block reason for a reviewer tool call, or null when allowed.
 * resolvedWritePath is the canonical path already resolved by the extension
 * glue; when omitted, the target is resolved lexically here.
 */
export function reviewerToolBlockReason(
  toolName: string,
  input: unknown,
  cwd: string,
  homeDir: string,
  testCommand: string | null | undefined,
  resolvedWritePath?: string | null,
): string | null {
  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const target = typeof args.path === "string" ? args.path : "";

  if (toolName === "edit") {
    return blocked(`tool "edit" on "${target}" is not allowed for reviewer: editing is never allowed`);
  }
  if (!REVIEWER_ALLOWED_TOOLS.has(toolName)) {
    const suffix = target.trim() !== "" ? ` at "${target}"` : "";
    return blocked(
      `tool "${toolName}"${suffix} is not allowed for reviewer: only read, grep, find, ls, bash and write are allowed`,
    );
  }
  if (toolName === "write") {
    if (target.trim() === "") return blocked("write with an empty path is not allowed for reviewer");
    const abs = resolvedWritePath !== undefined
      ? resolvedWritePath
      : resolveReviewerPath(target, cwd, homeDir);
    if (!abs) return blocked(`write to "${target}" could not be resolved inside .pi/reviews/`);
    const reviewsDir = resolve(resolve(cwd || "/"), ".pi", "reviews");
    const rel = relative(reviewsDir, abs);
    const inside = rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    if (!inside || !abs.endsWith(".json")) {
      return blocked(
        `write to "${target}" is only allowed inside .pi/reviews/ with a .json extension`,
      );
    }
    return null;
  }
  if (toolName === "bash") {
    const command = String(args.command ?? "");
    const detail = validateBashCommand(command, testCommand);
    if (detail) {
      const snippet = normalizeWhitespace(command).slice(0, 120);
      return blocked(`bash command "${snippet}" is not allowed for reviewer: ${detail}`);
    }
    return null;
  }
  return null;
}
