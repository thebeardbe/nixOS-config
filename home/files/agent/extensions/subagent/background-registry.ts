/**
 * In-memory registry for background subagent runs.
 *
 * Pure bookkeeping: no pi imports, no child processes and no wall-clock calls.
 * Callers pass every timestamp in, which keeps ordering, elapsed-time text and
 * eviction deterministic in tests. Spawning and announcement live in
 * background.ts.
 *
 * Exported API:
 *   class BackgroundRunRegistry
 *     start(input: StartBackgroundRunInput): StartBackgroundRunResult
 *     complete(runId, results, finishedAt): BackgroundRun | undefined
 *     cancel(runId, finishedAt): CancelBackgroundRunResult
 *     get(runId): BackgroundRun | undefined
 *     list(): BackgroundRun[]              running first, then finished, newest first
 *     activeRuns(): BackgroundRun[]
 *     finishedRuns(): BackgroundRun[]
 *     knownIds(): string[]
 *     formatStatus(now): string            one line per known run
 *     formatStatusFor(runId, now): string | undefined
 *   deriveRunState(results): "completed" | "failed"
 *   countFailedResults(results): number
 *   formatRunStatus(run, now): string
 *   MAX_FINISHED_RUNS = 20
 */

import type { AgentScope } from "./agents.ts";
import { MAX_ACTIVE_BACKGROUND_RUNS } from "./limits.ts";
import { isFailedResult, type SingleResult } from "./results.ts";

export type BackgroundRunMode = "single" | "parallel";
export type BackgroundRunState = "running" | "completed" | "failed" | "cancelled";

/** Most recent finished runs kept; older finished runs are evicted. */
export const MAX_FINISHED_RUNS = 20;

const RUN_ID_PREFIX = "bg-";
const MS_PER_SECOND = 1000;

export interface BackgroundRun {
	id: string;
	mode: BackgroundRunMode;
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	agents: string[];
	state: BackgroundRunState;
	startedAt: number;
	finishedAt?: number;
	results: SingleResult[];
}

export interface StartBackgroundRunInput {
	mode: BackgroundRunMode;
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	agents: string[];
	startedAt: number;
}

export type StartBackgroundRunResult = { ok: true; run: BackgroundRun } | { ok: false; reason: string };

export type CancelBackgroundRunResult =
	| { status: "unknown" }
	| { status: "finished"; run: BackgroundRun }
	| { status: "cancelled"; run: BackgroundRun };

export function deriveRunState(results: readonly SingleResult[]): "completed" | "failed" {
	return results.some((result) => isFailedResult(result)) ? "failed" : "completed";
}

export function countFailedResults(results: readonly SingleResult[]): number {
	return results.filter((result) => isFailedResult(result)).length;
}

function sequenceOf(runId: string): number {
	const parsed = Number.parseInt(runId.slice(RUN_ID_PREFIX.length), 10);
	return Number.isFinite(parsed) ? parsed : 0;
}

function compareNewestFirst(a: BackgroundRun, b: BackgroundRun, useFinishedAt: boolean): number {
	const aTime = useFinishedAt ? (a.finishedAt ?? a.startedAt) : a.startedAt;
	const bTime = useFinishedAt ? (b.finishedAt ?? b.startedAt) : b.startedAt;
	if (aTime !== bTime) return bTime - aTime;
	return sequenceOf(b.id) - sequenceOf(a.id);
}

export function formatRunStatus(run: BackgroundRun, now: number): string {
	const end = run.finishedAt ?? now;
	const elapsedSeconds = Math.max(0, Math.floor((end - run.startedAt) / MS_PER_SECOND));
	const agentsLabel = run.mode === "single" ? "agent" : "agents";
	const parts = [
		run.id,
		run.mode,
		run.state,
		`${agentsLabel}: ${run.agents.join(", ")}`,
		`elapsed: ${elapsedSeconds}s`,
	];
	if (run.state !== "running") parts.push(`failed: ${countFailedResults(run.results)}`);
	return parts.join(" | ");
}

export class BackgroundRunRegistry {
	private readonly runs = new Map<string, BackgroundRun>();
	private readonly finishedOrder: string[] = [];
	private readonly maxActive: number;
	private readonly maxFinished: number;
	private nextSequence = 1;

	constructor(maxActive = MAX_ACTIVE_BACKGROUND_RUNS, maxFinished = MAX_FINISHED_RUNS) {
		this.maxActive = maxActive;
		this.maxFinished = maxFinished;
	}

	start(input: StartBackgroundRunInput): StartBackgroundRunResult {
		const activeCount = this.activeRuns().length;
		if (activeCount >= this.maxActive) {
			return {
				ok: false,
				reason: `Cannot start background run: ${activeCount} active background runs already running (limit ${this.maxActive}).`,
			};
		}
		const id = `${RUN_ID_PREFIX}${this.nextSequence++}`;
		const run: BackgroundRun = {
			id,
			mode: input.mode,
			agentScope: input.agentScope,
			projectAgentsDir: input.projectAgentsDir,
			agents: [...input.agents],
			state: "running",
			startedAt: input.startedAt,
			results: [],
		};
		this.runs.set(id, run);
		return { ok: true, run };
	}

	complete(runId: string, results: SingleResult[], finishedAt: number): BackgroundRun | undefined {
		const run = this.runs.get(runId);
		if (!run || run.state !== "running") return undefined;
		run.results = results;
		run.state = deriveRunState(results);
		run.finishedAt = finishedAt;
		this.markFinished(runId);
		return run;
	}

	cancel(runId: string, finishedAt: number): CancelBackgroundRunResult {
		const run = this.runs.get(runId);
		if (!run) return { status: "unknown" };
		if (run.state !== "running") return { status: "finished", run };
		run.state = "cancelled";
		run.finishedAt = finishedAt;
		this.markFinished(runId);
		return { status: "cancelled", run };
	}

	get(runId: string): BackgroundRun | undefined {
		return this.runs.get(runId);
	}

	activeRuns(): BackgroundRun[] {
		return Array.from(this.runs.values())
			.filter((run) => run.state === "running")
			.sort((a, b) => compareNewestFirst(a, b, false));
	}

	finishedRuns(): BackgroundRun[] {
		return Array.from(this.runs.values())
			.filter((run) => run.state !== "running")
			.sort((a, b) => compareNewestFirst(a, b, true));
	}

	list(): BackgroundRun[] {
		return [...this.activeRuns(), ...this.finishedRuns()];
	}

	knownIds(): string[] {
		return this.list().map((run) => run.id);
	}

	formatStatus(now: number): string {
		const runs = this.list();
		if (runs.length === 0) return "No background runs.";
		return runs.map((run) => formatRunStatus(run, now)).join("\n");
	}

	formatStatusFor(runId: string, now: number): string | undefined {
		const run = this.get(runId);
		return run ? formatRunStatus(run, now) : undefined;
	}

	private markFinished(runId: string): void {
		this.finishedOrder.push(runId);
		while (this.finishedOrder.length > this.maxFinished) {
			const evicted = this.finishedOrder.shift();
			if (evicted) this.runs.delete(evicted);
		}
	}
}
