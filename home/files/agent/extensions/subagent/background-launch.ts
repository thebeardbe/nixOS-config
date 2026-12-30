/**
 * Launches one background subagent run (single or parallel), forwarding child
 * progress events to the shared progress runtime and recording the outcome.
 */

import type { AgentConfig, AgentScope } from "./agents.ts";
import { makeFailedResult } from "./background-helpers.ts";
import type { BackgroundTerminalOutcome } from "./background-lifecycle.ts";
import type { ProgressEvent } from "./background-progress.ts";
import type { BackgroundProgressRuntime } from "./background-progress-runtime.ts";
import type { BackgroundRun, BackgroundRunMode } from "./background-registry.ts";
import { MAX_CONCURRENCY } from "./limits.ts";
import type { SubagentStartArgs } from "./params.ts";
import { isFailedResult, type SingleResult, type SubagentDetails } from "./results.ts";
import { type DispatchDefaults, runSingleAgent } from "./run.ts";
import { mapWithConcurrencyLimit } from "./shared.ts";

export interface LaunchBackgroundRunOptions {
	cwd: string;
	runId: string;
	mode: BackgroundRunMode;
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	agents: AgentConfig[];
	dispatchDefaults: DispatchDefaults;
	params: SubagentStartArgs;
	controller: AbortController;
	reportWarning: (message: string) => void;
	recordOutcome: (runId: string, outcome: BackgroundTerminalOutcome) => BackgroundRun | undefined;
	progress: BackgroundProgressRuntime;
	onProgressActivity: () => void;
}

export function launchBackgroundRun(options: LaunchBackgroundRunOptions): void {
	const {
		cwd,
		runId,
		mode,
		agentScope,
		projectAgentsDir,
		agents,
		dispatchDefaults,
		params,
		controller,
		reportWarning,
		recordOutcome,
		progress,
		onProgressActivity,
	} = options;

	const makeDetails = (results: SingleResult[]): SubagentDetails => ({
		mode,
		agentScope,
		projectAgentsDir,
		results,
	});
	const onProgress = (event: ProgressEvent): void => {
		progress.record(runId, event);
		onProgressActivity();
	};

	const runOne = async (agentName: string, task: string, runCwd: string | undefined): Promise<SingleResult> => {
		try {
			return await runSingleAgent(
				cwd,
				dispatchDefaults,
				agents,
				agentName,
				task,
				runCwd,
				undefined,
				controller.signal,
				undefined,
				makeDetails,
				reportWarning,
				onProgress,
			);
		} catch (error) {
			if (controller.signal.aborted) throw error;
			const message = error instanceof Error ? error.message : String(error);
			reportWarning(`Background run ${runId} (${agentName}) failed: ${message}`);
			return makeFailedResult(agentName, task, message);
		}
	};

	void (async () => {
		try {
			const results =
				mode === "single"
					? [await runOne(params.agent ?? "", params.task ?? "", params.cwd)]
					: await mapWithConcurrencyLimit(params.tasks ?? [], MAX_CONCURRENCY, (item) =>
							runOne(item.agent, item.task, item.cwd),
						);
			// Results that arrived beat an abort: cancel must never drop a finished run's output.
			if (results.length === 0 && controller.signal.aborted) {
				recordOutcome(runId, { state: "cancelled" });
				return;
			}
			recordOutcome(runId, {
				state: results.some((result) => isFailedResult(result)) ? "failed" : "completed",
				results,
			});
		} catch (error) {
			if (controller.signal.aborted) {
				recordOutcome(runId, { state: "cancelled" });
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			reportWarning(`Background run ${runId} failed: ${message}`);
			const fallback =
				mode === "single"
					? [makeFailedResult(params.agent ?? "", params.task ?? "", message)]
					: (params.tasks ?? []).map((item) => makeFailedResult(item.agent, item.task, message));
			recordOutcome(runId, { state: "failed", results: fallback });
		}
	})();
}
