/**
 * Live progress runtime for background runs: owns the per-run tracker, the
 * JSONL log writer and per-run listeners used by the watch overlay and footer.
 */

import { randomBytes } from "node:crypto";
import type { BackgroundRun, BackgroundRunState } from "./background-registry.ts";
import { createProgressTracker, type ProgressEvent, type ProgressTracker } from "./background-progress.ts";
import { cleanupOldProgressLogs, createProgressLog, type ProgressLog } from "./background-progress-log.ts";

const INSTANCE_RANDOM_BYTES = 3;

export function createInstanceId(): string {
	return `${process.pid.toString(36)}${randomBytes(INSTANCE_RANDOM_BYTES).toString("hex")}`;
}

export interface BackgroundProgressRuntimeOptions {
	clock?: () => number;
	maxEntries?: number;
	instanceId?: string;
}

export interface BackgroundProgressRuntime {
	start(run: BackgroundRun, cwd: string, warn: (message: string) => void): void;
	record(runId: string, event: ProgressEvent): void;
	finish(runId: string, state: BackgroundRunState, outcome?: string, finishedAt?: number): void;
	activityOf(runId: string): string | undefined;
	getTracker(runId: string): ProgressTracker | undefined;
	subscribe(runId: string, listener: () => void): () => void;
	cleanup(now?: number): void;
	prune(validRunIds: Iterable<string>): void;
}

export function createBackgroundProgressRuntime(
	options: BackgroundProgressRuntimeOptions = {},
): BackgroundProgressRuntime {
	const clock = options.clock ?? (() => Date.now());
	if (!options.instanceId) {
		throw new Error('createBackgroundProgressRuntime requires the "instanceId" option');
	}
	const instanceId = options.instanceId;
	const trackers = new Map<string, ProgressTracker>();
	const logs = new Map<string, ProgressLog>();
	const listeners = new Map<string, Set<() => void>>();

	const notify = (runId: string): void => {
		const pending = listeners.get(runId);
		if (!pending) return;
		for (const listener of Array.from(pending)) listener();
	};

	return {
		start(run, cwd, warn): void {
			const tracker = createProgressTracker({ maxEntries: options.maxEntries });
			tracker.start();
			trackers.set(run.id, tracker);
			const log = createProgressLog(
				{
					instanceId,
					runId: run.id,
					mode: run.mode,
					agents: [...run.agents],
					cwd,
					startedAt: run.startedAt,
				},
				warn,
			);
			logs.set(run.id, log);
			notify(run.id);
		},
		record(runId, event): void {
			const tracker = trackers.get(runId);
			const log = logs.get(runId);
			if (!tracker) return;
			tracker.append(event);
			log?.appendEvent(event, clock());
			notify(runId);
		},
		finish(runId, state, outcome, finishedAt): void {
			if (state === "running") return;
			const tracker = trackers.get(runId);
			const log = logs.get(runId);
			const timestamp = finishedAt ?? clock();
			tracker?.finish(state, outcome);
			if (log) {
				log.finish(state, timestamp);
				logs.delete(runId);
			}
			notify(runId);
		},
		activityOf(runId): string | undefined {
			return trackers.get(runId)?.currentActivity;
		},
		getTracker(runId): ProgressTracker | undefined {
			return trackers.get(runId);
		},
		subscribe(runId, listener): () => void {
			let pending = listeners.get(runId);
			if (!pending) {
				pending = new Set();
				listeners.set(runId, pending);
			}
			pending.add(listener);
			return () => {
				const current = listeners.get(runId);
				if (!current) return;
				current.delete(listener);
				if (current.size === 0) listeners.delete(runId);
			};
		},
		cleanup(now): void {
			cleanupOldProgressLogs(now ?? clock());
		},
		prune(validRunIds): void {
			const keep = new Set(validRunIds);
			for (const runId of Array.from(trackers.keys())) {
				if (keep.has(runId)) continue;
				trackers.delete(runId);
				listeners.delete(runId);
			}
		},
	};
}
