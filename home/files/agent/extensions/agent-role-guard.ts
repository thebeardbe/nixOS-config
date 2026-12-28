import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { basename, dirname, join, resolve } from "node:path";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { bashTouchesTests, isTestPath } from "./lib/test-content.ts";
import { reviewerToolBlockReason, resolveReviewerPath } from "./lib/reviewer-guard.ts";
import { securityToolCallBlockReason } from "./lib/security-guard.ts";

/**
 * agent-role-guard: enforce role boundaries for subagents.
 *
 * The subagent extension sets PI_AGENT_ROLE=<agent name> on each child process.
 *
 *   builder      must not see or touch test code: read/grep/find/ls/edit/write
 *                and shell access to test paths are blocked. Searches must
 *                name an explicit non-test location too, because an unscoped
 *                search scans the whole tree and can surface test code.
 *                Running the test suite is allowed.
 *   test-writer  may only create or edit test files; a write to any other path
 *                is blocked so production code stays with the builder.
 *   reviewer     is restricted by an allow-list: only read, grep, find, ls,
 *                bash and write are allowed. It may write only
 *                <cwd>/.pi/reviews/<sha>.json, and bash is limited to
 *                read-only inspection utilities, read-only git subcommands
 *                and the repo's configured workflow test command.
 *   security-reviewer  is strictly read-only through an allow-list: only read,
 *                grep, find and ls are allowed. Every other tool, including
 *                bash, write, edit and unknown tools, is blocked by default.
 *
 * Config (environment):
 *   PI_ROLE_GUARD=off   disable
 *
 * Inactive for every other role and for the main (non-subagent) session.
 * The parent-side counterpart is `subagent-firewall.ts`.
 */

const ROLE = (process.env.PI_AGENT_ROLE ?? "").trim().toLowerCase();
const OFF = ["off", "0", "false"].includes((process.env.PI_ROLE_GUARD ?? "").trim().toLowerCase());

const BUILDER = "builder";
const TEST_WRITER = "test-writer";
const REVIEWER = "reviewer";
const SECURITY_REVIEWER = "security-reviewer";

function blockBuilder(reason: string) {
  return {
    block: true,
    reason:
      `Role guard (builder): ${reason}\n` +
      `Test code is owned by the test-writer agent and the builder must not read or change it. ` +
      `Ask the human if you need test information.`,
  };
}

function blockTestWriter(reason: string) {
  return {
    block: true,
    reason:
      `Role guard (test-writer): ${reason}\n` +
      `The test-writer may only create or edit test files. ` +
      `Report the production change you need and leave the code to the builder.`,
  };
}

function hasExplicitPath(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function blockReviewer(reason: string) {
  return { block: true, reason: `Role guard (reviewer): ${reason}` };
}

function canonicalizePath(absPath: string): string | null {
  try {
    return realpathSync(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      console.error(`[agent-role-guard] realpath failed for ${absPath}: ${String(err)}`);
      return null;
    }
  }
  try {
    if (lstatSync(absPath).isSymbolicLink()) return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      console.error(`[agent-role-guard] lstat failed for ${absPath}: ${String(err)}`);
      return null;
    }
  }
  const parent = dirname(absPath);
  if (parent === absPath) return null;
  const canonicalParent = canonicalizePath(parent);
  if (canonicalParent === null) return null;
  return join(canonicalParent, basename(absPath));
}

function readTestCommand(cwd: string): string | null {
  const settingsPath = resolve(cwd, ".pi", "settings.json");
  let raw: string;
  try {
    raw = readFileSync(settingsPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.error(`[agent-role-guard] could not read ${settingsPath}: ${String(err)}`);
    }
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as { workflow?: { testCommand?: unknown } };
    const testCommand = parsed?.workflow?.testCommand;
    return typeof testCommand === "string" && testCommand.trim() !== "" ? testCommand : null;
  } catch (err) {
    console.error(`[agent-role-guard] could not parse ${settingsPath}: ${String(err)}`);
    return null;
  }
}

function blockSecurityReviewer(reason: string) {
  return {
    block: true,
    reason:
      `Role guard (security-reviewer): ${reason}\n` +
      `The security-reviewer is strictly read-only and must not change state or reach the network. ` +
      `Report the finding instead of running the command.`,
  };
}

export default function (pi: ExtensionAPI) {
  if (OFF || (ROLE !== BUILDER && ROLE !== TEST_WRITER && ROLE !== REVIEWER && ROLE !== SECURITY_REVIEWER)) return;

  pi.on("tool_call", async (event, ctx) => {
    if (!event || typeof event !== "object" || !event.input || typeof event.input !== "object") {
      if (ROLE === REVIEWER) return blockReviewer("malformed tool event");
      if (ROLE === SECURITY_REVIEWER) return blockSecurityReviewer("malformed tool event");
      if (ROLE === TEST_WRITER) return blockTestWriter("malformed tool event");
      return blockBuilder("malformed tool event");
    }
    // The reviewer is restricted by a strict allow-list.
    if (ROLE === REVIEWER) {
      const homeDir = homedir();
      const realCwd = canonicalizePath(resolve(ctx.cwd)) ?? resolve(ctx.cwd);
      const testCommand = readTestCommand(realCwd);
      let resolvedWritePath: string | null | undefined;
      if (isToolCallEventType("write", event)) {
        const lexical = resolveReviewerPath(String(event.input?.path ?? ""), realCwd, homeDir);
        resolvedWritePath = lexical === null ? null : canonicalizePath(lexical);
      }
      const reason = reviewerToolBlockReason(
        event.toolName,
        event.input,
        realCwd,
        homeDir,
        testCommand,
        resolvedWritePath,
      );
      if (reason) return blockReviewer(reason);
      return;
    }

    // The security-reviewer is strictly read-only via an allow-list.
    if (ROLE === SECURITY_REVIEWER) {
      const reason = securityToolCallBlockReason(event.toolName, event.input);
      if (reason) return blockSecurityReviewer(reason);
      return;
    }

    // The test-writer owns the tests: it may only write test files.
    if (ROLE === TEST_WRITER) {
      if (isToolCallEventType("edit", event) || isToolCallEventType("write", event)) {
        const target = String(event.input?.path ?? "");
        if (!isTestPath(target)) return blockTestWriter(`writing non-test file "${target}"`);
      }
      return;
    }

    if (isToolCallEventType("read", event)) {
      const target = String(event.input?.path ?? "");
      if (isTestPath(target)) return blockBuilder(`reading test file "${target}"`);
      return;
    }

    if (isToolCallEventType("edit", event) || isToolCallEventType("write", event)) {
      const target = String(event.input?.path ?? "");
      if (isTestPath(target)) return blockBuilder(`modifying test file "${target}"`);
      return;
    }

    if (isToolCallEventType("ls", event)) {
      const target = String(event.input?.path ?? "");
      if (isTestPath(target)) return blockBuilder(`listing test directory "${target}"`);
      return;
    }

    if (isToolCallEventType("grep", event)) {
      const path = String(event.input?.path ?? "");
      const glob = String(event.input?.glob ?? "");
      if (isTestPath(path) || isTestPath(glob)) {
        return blockBuilder(`searching tests (path="${path || "."}", glob="${glob}")`);
      }
      if (!hasExplicitPath(path)) {
        return blockBuilder(
          `unscoped grep (no "path"), which searches the whole tree and can surface test code. ` +
            `Pass an explicit "path" that is not a test path.`,
        );
      }
      return;
    }

    if (isToolCallEventType("find", event)) {
      const path = String(event.input?.path ?? "");
      const pattern = String(event.input?.pattern ?? "");
      if (isTestPath(path) || isTestPath(pattern)) {
        return blockBuilder(`finding in tests (path="${path || "."}", pattern="${pattern}")`);
      }
      if (!hasExplicitPath(path)) {
        return blockBuilder(
          `unscoped find (no "path"), which searches the whole tree and can surface test code. ` +
            `Pass an explicit "path" that is not a test path.`,
        );
      }
      return;
    }

    if (isToolCallEventType("bash", event)) {
      const command = String(event.input?.command ?? "");
      if (bashTouchesTests(command)) {
        return blockBuilder(`shell access to a test path: ${command.slice(0, 120)}`);
      }
      return;
    }
  });
}
