/**
 * Background (non-blocking) subagent tools.
 *
 * subagent_start returns immediately after spawning a run with its own abort
 * controller; subagent_status, subagent_wait and subagent_cancel inspect,
 * await and stop those runs. When a live run finishes, the extension records
 * the outcome, emits `subagent:completed` and sends a follow-up message so an
 * idle orchestrator starts a turn and a busy one reads it afterwards.
 */

import * as path from "node:path";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import {
	backgroundToolResult as toolResult,
	clampTimeout,
	detailsForIds,
	emptyRunDetails,
	knownIdsText,
	makeFailedResult,
	runDetails,
	summarizeRun,
	type BackgroundRunDetails,
} from "./background-helpers.ts";
import {
	createBackgroundLifecycle,
	type BackgroundLifecycleSink,
} from "./background-lifecycle.ts";
import {
	BackgroundRunRegistry,
	type BackgroundRun,
	type BackgroundRunMode,
} from "./background-registry.ts";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionToolContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { MAX_CONCURRENCY, MAX_PARALLEL_TASKS } from "./limits.ts";
import {
	SubagentCancelParams,
	SubagentStartParams,
	SubagentStatusParams,
	SubagentWaitParams,
	type SubagentStartArgs,
} from "./params.ts";
import { isFailedResult, type SingleResult, type SubagentDetails } from "./results.ts";
import { type DispatchDefaults, runSingleAgent } from "./run.ts";
import { confirmProjectLocalAgents, mapWithConcurrencyLimit } from "./shared.ts";

export function registerBackgroundTools(pi: ExtensionAPI): void {
	const registry = new BackgroundRunRegistry();
	const sink: BackgroundLifecycleSink = {
		emit: (eventName, payload) => pi.events.emit(eventName, payload),
		sendMessage: (message, options) => pi.sendMessage(message, options),
	};
	const lifecycle = createBackgroundLifecycle({ sink, clock: () => Date.now(), registry });
	let acceptingWarnings = true;

	const launch = (
		ctx: ExtensionToolContext,
		runId: string,
		mode: BackgroundRunMode,
		agentScope: AgentScope,
		projectAgentsDir: string | null,
		agents: AgentConfig[],
		dispatchDefaults: DispatchDefaults,
		params: SubagentStartArgs,
		controller: AbortController,
		reportWarning: (message: string) => void,
	): void => {
		const makeDetails = (results: SingleResult[]): SubagentDetails => ({
			mode,
			agentScope,
			projectAgentsDir,
			results,
		});

		const runOne = async (agentName: string, task: string, cwd: string | undefined): Promise<SingleResult> => {
			try {
				return await runSingleAgent(
					ctx.cwd,
					dispatchDefaults,
					agents,
					agentName,
					task,
					cwd,
					undefined,
					controller.signal,
					undefined,
					makeDetails,
					reportWarning,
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
					lifecycle.recordOutcome(runId, { state: "cancelled" });
					return;
				}
				lifecycle.recordOutcome(runId, {
					state: results.some((result) => isFailedResult(result)) ? "failed" : "completed",
					results,
				});
			} catch (error) {
				if (controller.signal.aborted) {
					lifecycle.recordOutcome(runId, { state: "cancelled" });
					return;
				}
				const message = error instanceof Error ? error.message : String(error);
				reportWarning(`Background run ${runId} failed: ${message}`);
				const fallback =
					mode === "single"
						? [makeFailedResult(params.agent ?? "", params.task ?? "", message)]
						: (params.tasks ?? []).map((item) => makeFailedResult(item.agent, item.task, message));
				lifecycle.recordOutcome(runId, { state: "failed", results: fallback });
			}
		})();
	};

	pi.on("session_shutdown", () => {
		acceptingWarnings = false;
		lifecycle.shutdown();
	});

	pi.registerTool({
		name: "subagent_start",
		label: "Start Background Subagent",
		description: [
			"Start specialized subagents in the background and return immediately with a run id.",
			"Modes: single (agent + task) or parallel (tasks array). No chain mode.",
			"Use subagent_status, subagent_wait and subagent_cancel to inspect, await or stop the run.",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		parameters: SubagentStartParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const agentScope: AgentScope = params.agentScope ?? "user";
			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			const reportWarning = (message: string) => {
				if (acceptingWarnings) ctx.ui.notify(message, "warning");
			};
			const discovery = discoverAgents(ctx.cwd, agentScope, reportWarning);
			const agents = discovery.agents;

			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const mode: BackgroundRunMode = hasTasks ? "parallel" : "single";
			const makeDetails = (results: SingleResult[], runId?: string): BackgroundRunDetails => ({
				mode,
				agentScope,
				projectAgentsDir: discovery.projectAgentsDir,
				results,
				runId,
			});
			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";

			if (Number(hasTasks) + Number(hasSingle) !== 1) {
				return toolResult(
					`Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
					makeDetails([]),
					true,
				);
			}

			const requestedNames = hasTasks ? (params.tasks ?? []).map((item) => item.agent) : [params.agent ?? ""];
			const unknownNames = requestedNames.filter((name) => !agents.some((agent) => agent.name === name));
			if (unknownNames.length > 0) {
				const label = unknownNames.length === 1 ? "Unknown agent" : "Unknown agents";
				return toolResult(
					`${label}: ${unknownNames.map((name) => `"${name}"`).join(", ")}. Available agents: ${available}`,
					makeDetails([]),
					true,
				);
			}

			const approved = await confirmProjectLocalAgents({
				requestedAgentNames: new Set(requestedNames),
				agents,
				projectAgentsDir: discovery.projectAgentsDir,
				agentScope,
				confirmProjectAgents: params.confirmProjectAgents ?? true,
				ctx,
			});
			if (!approved) {
				return toolResult("Canceled: project-local agents not approved.", makeDetails([]));
			}

			if (hasTasks && (params.tasks?.length ?? 0) > MAX_PARALLEL_TASKS) {
				return toolResult(
					`Too many parallel tasks (${params.tasks?.length ?? 0}). Max is ${MAX_PARALLEL_TASKS}.`,
					makeDetails([]),
					true,
				);
			}

			const started = lifecycle.start({
				mode,
				agentScope,
				projectAgentsDir: discovery.projectAgentsDir,
				agents: requestedNames,
				startedAt: Date.now(),
			});
			if (!started.ok) return toolResult(started.reason, makeDetails([]), true);

			launch(
				ctx,
				started.run.id,
				mode,
				agentScope,
				discovery.projectAgentsDir,
				agents,
				dispatchDefaults,
				params,
				started.controller,
				reportWarning,
			);
			return toolResult(`Started ${started.run.id} (${mode}).`, makeDetails([], started.run.id));
		},
	});

	pi.registerTool({
		name: "subagent_status",
		label: "Background Subagent Status",
		description:
			"Show background subagent runs. Omit runId for one line per run (running first, then finished newest first); pass runId for one run.",
		parameters: SubagentStatusParams,

		async execute(_toolCallId, params) {
			const now = Date.now();
			if (params.runId !== undefined) {
				const run = registry.get(params.runId);
				if (!run) {
					return toolResult(
						`Unknown run id: ${params.runId}. Known ids: ${knownIdsText(registry)}`,
						emptyRunDetails(params.runId),
						true,
					);
				}
				return toolResult(registry.formatStatusFor(params.runId, now) ?? "", runDetails(run));
			}
			return toolResult(registry.formatStatus(now), emptyRunDetails(undefined));
		},
	});

	pi.registerTool({
		name: "subagent_wait",
		label: "Wait for Background Subagent",
		description:
			"Wait for a background subagent run (or every active run when runId is omitted). Returns the same summary text as the foreground subagent tool.",
		parameters: SubagentWaitParams,

		async execute(_toolCallId, params) {
			if (params.runId !== undefined) {
				if (!registry.get(params.runId)) {
					return toolResult(
						`Unknown run id: ${params.runId}. Known ids: ${knownIdsText(registry)}`,
						emptyRunDetails(params.runId),
						true,
					);
				}
			}

			const waitedIds =
				params.runId !== undefined ? [params.runId] : registry.activeRuns().map((run) => run.id);
			if (waitedIds.length === 0) {
				return toolResult("No active background runs.", emptyRunDetails(undefined));
			}

			const timeoutMs = clampTimeout(params.timeoutMs);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const waits = waitedIds.map((id) => lifecycle.waitForRun(id));
			const finished = Promise.all(waits.map((wait) => wait.promise)).then(() => "finished" as const);
			const timeout = new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), timeoutMs);
			});
			const outcome = await Promise.race([finished, timeout]);
			if (timer) clearTimeout(timer);

			if (outcome === "timeout") {
				for (const wait of waits) wait.dispose();
				const stillRunning = waitedIds.filter((id) => registry.get(id)?.state === "running");
				if (stillRunning.length > 0) {
					return toolResult(
						`Timed out after ${timeoutMs}ms. Still running: ${stillRunning.join(", ")}`,
						detailsForIds(registry, waitedIds),
					);
				}
			}

			const runs = waitedIds
				.map((id) => registry.get(id))
				.filter((run): run is BackgroundRun => run !== undefined);
			const blocks = runs.map((run) =>
				runs.length === 1 ? summarizeRun(run) : `### ${run.id} (${run.mode})\n\n${summarizeRun(run)}`,
			);
			const text = blocks.join("\n\n---\n\n") || "No background run results.";
			const isError = runs.some(
				(run) => run.state === "failed" || run.results.some((result) => isFailedResult(result)),
			);
			return toolResult(text, detailsForIds(registry, waitedIds), isError);
		},
	});

	pi.registerTool({
		name: "subagent_cancel",
		label: "Cancel Background Subagent",
		description: "Cancel a running background subagent run by id.",
		parameters: SubagentCancelParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const run = registry.get(params.runId);
			if (!run) {
				return toolResult(
					`Unknown run id: ${params.runId}. Known ids: ${knownIdsText(registry)}`,
					emptyRunDetails(params.runId),
					true,
				);
			}
			if (run.state !== "running") {
				return toolResult(`Run ${run.id} already finished (${run.state}).`, runDetails(run));
			}

			const aborted = lifecycle.requestCancel(run.id);
			if (!aborted) {
				ctx.ui.notify(`Background run ${run.id} had no abort controller; marking it cancelled.`, "warning");
				lifecycle.recordOutcome(run.id, { state: "cancelled" });
			}
			return toolResult(`Cancelled ${run.id}`, runDetails(run));
		},
	});
}
