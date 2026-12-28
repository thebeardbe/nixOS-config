/**
 * Formatting and result helpers for the background subagent tools.
 *
 * Extracted from background.ts so the tool registration file stays inside the
 * size budget while keeping the shared summary wording in summary.ts.
 */

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { AgentScope } from "./agents.ts";
import type { BackgroundRun, BackgroundRunMode, BackgroundRunRegistry } from "./background-registry.ts";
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
