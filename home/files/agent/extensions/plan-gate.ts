import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { isMutatingBash } from "./lib/bash-mutation.ts";

/**
 * plan-gate: make the agent propose before it builds.
 *
 * On the first file-changing action of a session it stops and asks the human
 * to confirm that a plan was presented and approved. Once approved, the gate
 * stays open for the rest of the session.
 *
 * Config (environment):
 *   PI_PLAN_GATE=off   disable
 *
 * Non-interactive modes (no UI) are never gated, so scripts keep working.
 */

const OFF = ["off", "0", "false"].includes((process.env.PI_PLAN_GATE ?? "").toLowerCase());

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
    if (OFF || approved) return;
    if (!ctx.hasUI) return; // never break non-interactive runs

    let mutating = false;
    if (isToolCallEventType("edit", event) || isToolCallEventType("write", event)) {
      mutating = true;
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
