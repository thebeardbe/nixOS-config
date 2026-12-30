/**
 * Human-facing `/subagents` command: lists background runs or prints one
 * run's summary text. The model-facing equivalent is the `subagent_status`
 * tool.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { knownIdsText, summarizeRun } from "./background-helpers.ts";
import type { BackgroundRunRegistry } from "./background-registry.ts";

const SUBAGENTS_COMMAND = "subagents";

export function registerSubagentsCommand(pi: ExtensionAPI, registry: BackgroundRunRegistry): void {
	pi.registerCommand(SUBAGENTS_COMMAND, {
		description: "List background subagent runs or show one run's summary",
		handler: async (args, ctx) => {
			const runId = args.trim();
			if (runId === "") {
				const now = Date.now();
				const runs = registry.list();
				const activeCount = registry.activeRuns().length;
				const finishedCount = runs.length - activeCount;
				const lines = [
					runs.length === 0 ? "No background runs." : registry.formatStatus(now),
					`Summary: ${activeCount} running, ${finishedCount} finished.`,
				];
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			const run = registry.get(runId);
			if (!run) {
				ctx.ui.notify(`Unknown run id: ${runId}. Known ids: ${knownIdsText(registry)}`, "warning");
				return;
			}
			if (run.state === "running") {
				ctx.ui.notify(`Run ${run.id} still running (${run.mode}).`, "info");
				return;
			}
			ctx.ui.notify(summarizeRun(run), "info");
		},
	});
}
