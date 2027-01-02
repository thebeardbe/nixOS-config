/**
 * Background (non-blocking) subagent tools: start, status, cancel.
 * A finished run emits `subagent:completed` and always sends a follow-up
 * message.
 */

import * as path from "node:path";
import { type AgentScope, discoverAgents } from "./agents.ts";
import {
	backgroundToolResult as toolResult,
	emptyRunDetails,
	knownIdsText,
	runDetails,
	type BackgroundRunDetails,
} from "./background-helpers.ts";
import { registerSubagentsCommand } from "./background-command.ts";
import { createHerdrMirror } from "./background-herdr.ts";
import { launchBackgroundRun } from "./background-launch.ts";
import {
	createBackgroundLifecycle,
	type BackgroundLifecycleSink,
	type BackgroundTerminalOutcome,
} from "./background-lifecycle.ts";
import { createBackgroundProgressRuntime, createInstanceId } from "./background-progress-runtime.ts";
import {
	BackgroundRunRegistry,
	type BackgroundRun,
	type BackgroundRunMode,
} from "./background-registry.ts";
import { createBackgroundStatus } from "./background-status.ts";
import { CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { MAX_PARALLEL_TASKS } from "./limits.ts";
import {
	SubagentCancelParams,
	SubagentStartParams,
	SubagentStatusParams,
} from "./params.ts";
import { isFailedResult, type SingleResult } from "./results.ts";
import type { DispatchDefaults } from "./run.ts";
import { confirmProjectLocalAgents } from "./shared.ts";

export function registerBackgroundTools(pi: ExtensionAPI): void {
	const instanceId = createInstanceId();
	const registry = new BackgroundRunRegistry();
	const progress = createBackgroundProgressRuntime({ instanceId });
	const herdr = createHerdrMirror({ instanceId });
	const activityOf = (runId: string): string | undefined => progress.activityOf(runId);
	const status = createBackgroundStatus(registry, { activityOf });
	const sink: BackgroundLifecycleSink = {
		emit: (eventName, payload) => pi.events.emit(eventName, payload),
		sendMessage: (message, options) => pi.sendMessage(message, options),
	};
	const lifecycle = createBackgroundLifecycle({ sink, clock: () => Date.now(), registry });
	const outcomeSummary = (outcome: BackgroundTerminalOutcome): string | undefined => {
		if (outcome.state === "cancelled") return undefined;
		const failed = outcome.results.filter((result) => isFailedResult(result)).length;
		if (outcome.state === "failed" && failed > 0) return `${failed}/${outcome.results.length} failed`;
		if (outcome.results.length === 1) return outcome.results[0].agent;
		return `${outcome.results.length} agents`;
	};
	const recordOutcome = (
		runId: string,
		outcome: BackgroundTerminalOutcome,
	): BackgroundRun | undefined => {
		const finished = lifecycle.recordOutcome(runId, outcome);
		if (finished) {
			progress.finish(
				runId,
				finished.state,
				outcomeSummary(outcome),
				finished.finishedAt ?? Date.now(),
			);
			progress.prune(registry.knownIds());
			status.onFinished();
		}
		return finished;
	};
	let acceptingWarnings = true;

	pi.on("session_start", () => {
		herdr.resetSession();
		progress.cleanup();
	});
	pi.on("session_shutdown", () => {
		acceptingWarnings = false;
		herdr.resetSession();
		const activeIds = registry.activeRuns().map((run) => run.id);
		lifecycle.shutdown();
		for (const runId of activeIds) {
			const run = registry.get(runId);
			if (run && run.state !== "running") {
				progress.finish(runId, run.state, undefined, run.finishedAt ?? Date.now());
			}
		}
		progress.prune(registry.knownIds());
		status.shutdown();
	});
	pi.on("agent_start", () => {
		status.setPiAgentActive(true);
	});
	pi.on("agent_settled", () => {
		status.setPiAgentActive(false);
		status.scheduleUpdate();
	});

	pi.registerTool({
		name: "subagent_start",
		label: "Start Background Subagent",
		description: [
			"Start specialized subagents in the background and return immediately with a run id.",
			"Modes: single (agent + task) or parallel (tasks array). No chain mode.",
			"When a run finishes its result is delivered automatically as a follow-up message headed with the run id, agent and outcome.",
			"After subagent_start, end your turn and read the result from the completion follow-up message; never poll subagent_status (no waiting tool exists; do not try to block the turn).",
			"Use subagent_cancel to stop a running run.",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		parameters: SubagentStartParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			status.captureContext(ctx);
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

			progress.start(started.run, ctx.cwd, reportWarning);
			herdr.launch({
				target: {
					runId: started.run.id,
					firstAgent: requestedNames[0] ?? "agent",
					cwd: ctx.cwd,
				},
				warn: reportWarning,
				onAddress: (address) => {
					registry.setHerdrAddress(started.run.id, address);
				},
			});
			launchBackgroundRun({
				cwd: ctx.cwd,
				runId: started.run.id,
				mode,
				agentScope,
				projectAgentsDir: discovery.projectAgentsDir,
				agents,
				dispatchDefaults,
				params,
				controller: started.controller,
				reportWarning,
				recordOutcome,
				progress,
				onProgressActivity: () => status.onActivity(),
			});
			status.onStarted();
			return toolResult(`Started ${started.run.id} (${mode}).`, makeDetails([], started.run.id));
		},
	});

	pi.registerTool({
		name: "subagent_status",
		label: "Background Subagent Status",
		description:
			"Show background subagent runs with a single on-demand check, not polling or a polling loop; results arrive automatically as follow-up messages. Omit runId for one line per run (running first, then finished newest first); pass runId for one run.",
		parameters: SubagentStatusParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			status.captureContext(ctx);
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
				return toolResult(registry.formatStatusFor(params.runId, now, activityOf) ?? "", runDetails(run));
			}
			return toolResult(registry.formatStatus(now, activityOf), emptyRunDetails(undefined));
		},
	});

	pi.registerTool({
		name: "subagent_cancel",
		label: "Cancel Background Subagent",
		description: "Cancel a running background subagent run by id.",
		parameters: SubagentCancelParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			status.captureContext(ctx);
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
				recordOutcome(run.id, { state: "cancelled" });
			}
			return toolResult(`Cancelled ${run.id}`, runDetails(run));
		},
	});

	registerSubagentsCommand(pi, registry, progress);
}
