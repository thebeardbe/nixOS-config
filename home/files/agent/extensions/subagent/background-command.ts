/**
 * Human-facing `/subagents` command: lists background runs, shows one run's
 * status or summary, or opens `/subagents watch`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { knownIdsText, summarizeRun } from "./background-helpers.ts";
import type { BackgroundProgressRuntime } from "./background-progress-runtime.ts";
import { formatHerdrMirrorHint, type BackgroundRunRegistry } from "./background-registry.ts";
import { handleWatchSubcommand } from "./background-watch.ts";

const SUBAGENTS_COMMAND = "subagents";
const WATCH_SUBCOMMAND = "watch";

export function registerSubagentsCommand(
	pi: ExtensionAPI,
	registry: BackgroundRunRegistry,
	progress?: BackgroundProgressRuntime,
): void {
	pi.registerCommand(SUBAGENTS_COMMAND, {
		description: "List background subagent runs, show one run's summary, or watch a live run",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const tokens = trimmed.split(/\s+/).filter(Boolean);
			if (tokens[0] === WATCH_SUBCOMMAND) {
				await handleWatchSubcommand(tokens[1], ctx, registry, progress);
				return;
			}
			const activityOf = progress ? (runId: string) => progress.activityOf(runId) : undefined;
			const runId = trimmed;
			if (runId === "") {
				const now = Date.now();
				const runs = registry.list();
				const activeCount = registry.activeRuns().length;
				const finishedCount = runs.length - activeCount;
				const lines = [
					runs.length === 0 ? "No background runs." : registry.formatStatus(now, activityOf),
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
			const herdrHint = formatHerdrMirrorHint(run);
			const herdrSuffix = herdrHint ? ` | ${herdrHint}` : "";
			if (run.state === "running") {
				const activity = activityOf?.(run.id);
				const suffix = activity ? ` Activity: ${activity}` : "";
				ctx.ui.notify(`Run ${run.id} still running (${run.mode}).${suffix}${herdrSuffix}`, "info");
				return;
			}
			ctx.ui.notify(`${summarizeRun(run)}${herdrSuffix}`, "info");
		},
	});
}
