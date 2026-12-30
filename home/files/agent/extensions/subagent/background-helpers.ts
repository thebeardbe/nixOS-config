/**
 * Formatting and result helpers for the background subagent tools.
 *
 * Extracted from background.ts so the tool registration file stays inside the
 * size budget while keeping the shared summary wording in summary.ts.
 */

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { AgentScope } from "./agents.ts";
import { countFailedResults, type BackgroundRun, type BackgroundRunMode, type BackgroundRunRegistry } from "./background-registry.ts";
import type { SingleResult } from "./results.ts";
import { buildParallelSummary, buildSingleSummary } from "./summary.ts";

export const DEFAULT_WAIT_TIMEOUT_MS = 300_000;
export const MIN_WAIT_TIMEOUT_MS = 1_000;
export const MAX_WAIT_TIMEOUT_MS = 600_000;
const FAILED_EXIT_CODE = 1;

export interface BackgroundRunDetails {
	mode: BackgroundRunMode;
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
	runId?: string;
}

export interface SubagentCompletedEvent {
	runId: string;
	mode: BackgroundRunMode;
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

export function emptyRunDetails(runId?: string): BackgroundRunDetails {
	return { mode: "single", agentScope: "user", projectAgentsDir: null, results: [], runId };
}

export function clampTimeout(timeoutMs: number | undefined): number {
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return DEFAULT_WAIT_TIMEOUT_MS;
	return Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(MIN_WAIT_TIMEOUT_MS, Math.floor(timeoutMs)));
}

export function makeFailedResult(agent: string, task: string, message: string): SingleResult {
	return {
		agent,
		agentSource: "unknown",
		task,
		exitCode: FAILED_EXIT_CODE,
		messages: [],
		stderr: message,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		errorMessage: message,
	};
}

export function summarizeRun(run: BackgroundRun): string {
	if (run.state === "cancelled") return `Cancelled ${run.id}`;
	if (run.mode === "single") {
		const result = run.results[0];
		return result ? buildSingleSummary(result).text : "(no output)";
	}
	return buildParallelSummary(run.results);
}

/**
 * One-line attribution header for a finished background run's follow-up
 * message. Input is the finished BackgroundRun (id, mode, agents, state and
 * results); returns the run id, agent names and outcome (completed, failed,
 * cancelled or completed with N failure(s)), without any summary body.
 */
export function formatBackgroundFollowUpHeader(run: BackgroundRun): string {
	const agents = run.agents.length > 0 ? run.agents.join(", ") : "unknown";
	const subject = `Background subagent ${run.id} (${agents})`;
	if (run.state === "cancelled") return `${subject} cancelled:`;
	if (run.state === "failed") {
		const failedCount = countFailedResults(run.results);
		// Parallel runs report partial failures alongside the completed wording.
		if (run.mode === "parallel" && failedCount > 0) {
			const failures = failedCount === 1 ? "1 failure" : `${failedCount} failures`;
			return `${subject} completed with ${failures}:`;
		}
		return `${subject} failed:`;
	}
	return `${subject} completed:`;
}

export function runDetails(run: BackgroundRun): BackgroundRunDetails {
	return {
		mode: run.mode,
		agentScope: run.agentScope,
		projectAgentsDir: run.projectAgentsDir,
		results: run.results,
		runId: run.id,
	};
}

export function detailsForIds(registry: BackgroundRunRegistry, ids: string[]): BackgroundRunDetails {
	const runs = ids
		.map((id) => registry.get(id))
		.filter((run): run is BackgroundRun => run !== undefined);
	if (runs.length === 1) return runDetails(runs[0]);
	const first = runs[0];
	return {
		mode: runs.length > 1 ? "parallel" : (first?.mode ?? "single"),
		agentScope: first?.agentScope ?? "user",
		projectAgentsDir: first?.projectAgentsDir ?? null,
		results: runs.flatMap((run) => run.results),
		runId: undefined,
	};
}

export function formatRunIdentifier(run: BackgroundRun): string {
	const agents = run.agents.length > 0 ? run.agents.join("+") : "unknown";
	return `${run.id} ${agents}`;
}

export function formatActiveRunsMessage(runs: readonly BackgroundRun[]): string {
	const label = runs.length === 1 ? "background subagent" : "background subagents";
	return `${runs.length} ${label}: ${runs.map(formatRunIdentifier).join(", ")}`;
}

const MAX_NAMED_ACTIVE_RUNS = 2;

export function formatSubagentsFooterStatus(
	registry: BackgroundRunRegistry,
	activityOf?: (runId: string) => string | undefined,
): string | undefined {
	const active = registry.activeRuns();
	const finishedCount = registry.finishedRuns().length;
	if (active.length === 0 && finishedCount === 0) return undefined;
	if (active.length === 0) return `subagents: ${finishedCount} done`;
	const named = active.slice(0, MAX_NAMED_ACTIVE_RUNS).map((run) => {
		const agent = run.agents.length > 0 ? run.agents.join("+") : "unknown";
		const activity = activityOf?.(run.id);
		return activity ? `${agent} (${activity})` : agent;
	});
	const remaining = active.length - named.length;
	if (remaining > 0) named.push(`+${remaining} more`);
	const activeText = `${active.length} running: ${named.join(", ")}`;
	if (finishedCount > 0) return `subagents: ${finishedCount} done, ${activeText}`;
	return `subagents: ${activeText}`;
}

export function backgroundToolResult(
	text: string,
	details: BackgroundRunDetails,
	isError = false,
): AgentToolResult<BackgroundRunDetails> {
	return {
		content: [{ type: "text", text }],
		details,
		...(isError ? { isError: true } : {}),
	};
}

export function knownIdsText(registry: BackgroundRunRegistry): string {
	const ids = registry.knownIds();
	return ids.length > 0 ? ids.join(", ") : "none";
}
