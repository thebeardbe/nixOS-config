import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isMutatingBash } from "./lib/bash-mutation.ts";

/**
 * plan-gate: ask the human to confirm a plan before the first file change.
 * Note/scratch writes, role sessions, and non-interactive runs are not gated.
 * Set PI_PLAN_GATE=off to disable.
 */

const OFF = ["off", "0", "false"].includes((process.env.PI_PLAN_GATE ?? "").toLowerCase());

function inRoleSession(): boolean {
  return (process.env.PI_AGENT_ROLE ?? "").trim() !== "";
}

function canonicalPath(absPath: string): string {
  let current = absPath;
  const missing: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return missing.length ? join(real, ...missing.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        console.error(`[plan-gate] realpath failed for ${current}: ${String(err)}`);
        return absPath;
      }
      const parent = dirname(current);
      if (parent === current) return absPath;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isNotePath(rawPath: string, cwd: string): boolean {
  if (!rawPath) return false;
  const expanded =
    rawPath === "~" ? homedir() : rawPath.startsWith("~/") ? join(homedir(), rawPath.slice(2)) : rawPath;
  const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  const target = canonicalPath(absolute);
  const roots = [
    resolve(cwd, ".pi", "notes"),
    resolve(cwd, ".scratch"),
    resolve(homedir(), "Documents", "agent-notes"),
    "/tmp",
  ].map(canonicalPath);
  return roots.some((root) => isInside(root, target));
}

function actionLabel(event: { toolName: string; input: Record<string, unknown> }): string {
  if (event.toolName === "edit" || event.toolName === "write") {
    const p = String(event.input.path ?? "?");
    return `${event.toolName} ${p}`;
  }
  if (event.toolName === "bash") {
    const c = String(event.input.command ?? "").replace(/\s+/g, " ").trim();
    return `bash: ${c.length > 100 ? c.slice(0, 100) + "..." : c}`;
  }
  return event.toolName;
}

export default function (pi: ExtensionAPI) {
  let approved = false;

  pi.on("session_start", () => {
    approved = false;
  });

  pi.on("tool_call", async (event, ctx) => {
    if (inRoleSession() || OFF || approved) return;
    if (!ctx.hasUI) return; // never break non-interactive runs

    let mutating = false;
    if (isToolCallEventType("edit", event) || isToolCallEventType("write", event)) {
      const target = String(event.input.path ?? "");
      mutating = !isNotePath(target, ctx.cwd || process.cwd());
    } else if (isToolCallEventType("bash", event)) {
      mutating = isMutatingBash(String(event.input.command ?? ""));
    }
    if (!mutating) return;

    const label = actionLabel(event as unknown as { toolName: string; input: Record<string, unknown> });
    const choice = await ctx.ui.select(
      `Implementation about to start\n${label}\n\nDid the agent present a plan you approve?`,
      ["Proceed - the plan was approved", "Stop - present a numbered plan first"],
    );

    if (choice && choice.startsWith("Proceed")) {
      approved = true;
      ctx.ui.notify("plan-gate open: proceeding with implementation for this session.", "info");
      return;
    }

    return {
      block: true,
      terminate: true,
      reason:
        "The user wants a plan before any changes. Stop now and change nothing.\n" +
        "Present a short numbered plan in this shape: Goal, Steps (each with the files it touches), " +
        "Approach and rejected alternatives, Verification (automated gates plus the manual test the user will run), Open questions. " +
        "Then ask the user to Proceed, Adjust, or Cancel. Only implement after they approve. " +
        "See the plan-first skill.",
    };
  });
}
