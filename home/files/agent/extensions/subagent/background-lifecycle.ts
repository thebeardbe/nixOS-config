/**
 * Run lifecycle, waiter tracking and announcement for background subagents.
 *
 * No pi runtime imports and no child processes: unit tests can drive this with
 * a stub sink, a fake clock and a BackgroundRunRegistry.
 *
 * Factory:
 *   createBackgroundLifecycle({ sink, clock, registry })
 *     sink      { emit(eventName, payload), sendMessage(message, options) }
 *               emit receives ("subagent:completed", payload) for a finished
 *               run; sendMessage receives the follow-up custom message and
 *               { deliverAs: "followUp", triggerTurn: true }.
 *     clock     () => number, supplies every finishedAt timestamp.
 *     registry  BackgroundRunRegistry holding run state.
 *
 * Returned operations:
 *   start(input: StartBackgroundRunInput)
 *     Starts a run in the registry and attaches a fresh AbortController.
 *     Returns { ok: true, run, controller } or { ok: false, reason }.
 *   registerController(runId, controller)
 *     Attaches or replaces the AbortController for a known run. Returns false
 *     when the run is unknown.
 *   getController(runId)
 *     The controller currently attached to a run, if any.
 *   requestCancel(runId)
 *     Aborts the run's controller without recording a terminal state, so a
 *     completion whose results have already arrived can still win. Returns
 *     true when a controller was aborted, false for unknown or finished runs
 *     and for a running run with no controller.
 *   recordOutcome(runId, outcome)
 *     The single terminal-state writer. outcome is either
 *       { state: "completed" | "failed", results: SingleResult[] }
 *       | { state: "cancelled" }
 *     Completed/failed outcomes store results and let the registry derive the
 *     final state from them. A call for an unknown or already terminal run is
 *     ignored, so each run finishes exactly once. On success it removes the
 *     controller, resolves waiters, announces the run (unless shut down) and
 *     returns the finished run.
 *   waitForRun(runId)
 *     Returns { promise, dispose }. promise resolves once the run is no longer
 *     running, and immediately when the run is unknown or already finished.
 *     dispose removes only this wait registration, leaving concurrent waits on
 *     the same run registered.
 *   notifyWaiters(runId)
 *     Resolves and clears every waiter currently registered for a run.
 *   announce(run)
 *     Emits the event and sends the follow-up message for a finished run at
 *     most once. No-op for running runs, after shutdown, or for a run already
 *     announced.
 *   shutdown()
 *     Permanently suppresses announcements, aborts every active run, records
 *     each active run as cancelled and resolves its waiters.
 */

import type { SubagentCompletedEvent } from "./background-helpers.ts";
import { summarizeRun } from "./background-helpers.ts";
import type {
	BackgroundRun,
	BackgroundRunRegistry,
	StartBackgroundRunInput,
} from "./background-registry.ts";
import type { SingleResult } from "./results.ts";

export const SUBAGENT_COMPLETED_EVENT = "subagent:completed";
export const BACKGROUND_MESSAGE_TYPE = "subagent.background";

export interface BackgroundFollowUpMessage {
	customType: typeof BACKGROUND_MESSAGE_TYPE;
	content: string;
	display: true;
	details: SubagentCompletedEvent;
}

export interface BackgroundFollowUpOptions {
	deliverAs: "followUp";
	triggerTurn: true;
}

export interface BackgroundLifecycleSink {
	emit(eventName: string, payload: SubagentCompletedEvent): void;
	sendMessage(message: BackgroundFollowUpMessage, options: BackgroundFollowUpOptions): void;
}

export type BackgroundTerminalOutcome =
	| { state: "completed" | "failed"; results: SingleResult[] }
	| { state: "cancelled" };

export interface BackgroundWaitHandle {
	promise: Promise<void>;
	dispose(): void;
}

export type StartBackgroundRunResult =
	| { ok: true; run: BackgroundRun; controller: AbortController }
	| { ok: false; reason: string };

export interface BackgroundLifecycleOptions {
	sink: BackgroundLifecycleSink;
	clock: () => number;
	registry: BackgroundRunRegistry;
}

export interface BackgroundLifecycle {
	start(input: StartBackgroundRunInput): StartBackgroundRunResult;
	registerController(runId: string, controller: AbortController): boolean;
	getController(runId: string): AbortController | undefined;
	requestCancel(runId: string): boolean;
	recordOutcome(runId: string, outcome: BackgroundTerminalOutcome): BackgroundRun | undefined;
	waitForRun(runId: string): BackgroundWaitHandle;
	notifyWaiters(runId: string): void;
	announce(run: BackgroundRun): void;
	shutdown(): void;
}

export function createBackgroundLifecycle(options: BackgroundLifecycleOptions): BackgroundLifecycle {
	const { sink, clock, registry } = options;
	const controllers = new Map<string, AbortController>();
	const waiters = new Map<string, Set<() => void>>();
	const announced = new Set<string>();
	let announcing = true;

	const start = (input: StartBackgroundRunInput): StartBackgroundRunResult => {
		const started = registry.start(input);
		if (!started.ok) return started;
		const controller = new AbortController();
		controllers.set(started.run.id, controller);
		return { ok: true, run: started.run, controller };
	};

	const registerController = (runId: string, controller: AbortController): boolean => {
		if (!registry.get(runId)) return false;
		controllers.set(runId, controller);
		return true;
	};

	const getController = (runId: string): AbortController | undefined => controllers.get(runId);

	const requestCancel = (runId: string): boolean => {
		const run = registry.get(runId);
		if (!run || run.state !== "running") return false;
		const controller = controllers.get(runId);
		if (!controller) return false;
		controller.abort();
		return true;
	};

	const notifyWaiters = (runId: string): void => {
		const pending = waiters.get(runId);
		if (!pending) return;
		waiters.delete(runId);
		for (const resolve of pending) resolve();
	};

	const waitForRun = (runId: string): BackgroundWaitHandle => {
		const run = registry.get(runId);
		if (!run || run.state !== "running") {
			return { promise: Promise.resolve(), dispose: () => {} };
		}

		let resolveWait: () => void = () => {};
		const promise = new Promise<void>((resolve) => {
			resolveWait = resolve;
		});
		let settled = false;
		const waiter = (): void => {
			settled = true;
			resolveWait();
		};
		let pending = waiters.get(runId);
		if (!pending) {
			pending = new Set();
			waiters.set(runId, pending);
		}
		pending.add(waiter);

		const dispose = (): void => {
			if (settled) return;
			settled = true;
			const current = waiters.get(runId);
			if (!current) return;
			current.delete(waiter);
			if (current.size === 0) waiters.delete(runId);
		};

		return { promise, dispose };
	};

	const announce = (run: BackgroundRun): void => {
		if (!announcing || run.state === "running" || announced.has(run.id)) return;
		announced.add(run.id);
		const payload: SubagentCompletedEvent = {
			runId: run.id,
			mode: run.mode,
			agentScope: run.agentScope,
			projectAgentsDir: run.projectAgentsDir,
			results: run.results,
		};
		sink.emit(SUBAGENT_COMPLETED_EVENT, payload);
		sink.sendMessage(
			{
				customType: BACKGROUND_MESSAGE_TYPE,
				content: summarizeRun(run),
				display: true,
				details: payload,
			},
			{ deliverAs: "followUp", triggerTurn: true },
		);
	};

	const recordOutcome = (
		runId: string,
		outcome: BackgroundTerminalOutcome,
	): BackgroundRun | undefined => {
		const run = registry.get(runId);
		if (!run || run.state !== "running") return undefined;

		const finishedAt = clock();
		let finished: BackgroundRun | undefined;
		if (outcome.state === "cancelled") {
			const cancelled = registry.cancel(runId, finishedAt);
			if (cancelled.status !== "cancelled") return undefined;
			finished = cancelled.run;
		} else {
			finished = registry.complete(runId, outcome.results, finishedAt);
			if (!finished) return undefined;
		}

		controllers.delete(runId);
		notifyWaiters(runId);
		announce(finished);
		return finished;
	};

	const shutdown = (): void => {
		announcing = false;
		for (const run of registry.activeRuns()) {
			controllers.get(run.id)?.abort();
			recordOutcome(run.id, { state: "cancelled" });
		}
		controllers.clear();
		waiters.clear();
	};

	return {
		start,
		registerController,
		getController,
		requestCancel,
		recordOutcome,
		waitForRun,
		notifyWaiters,
		announce,
		shutdown,
	};
}
