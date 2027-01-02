/**
 * Pure lifecycle: state transitions, announcements and shutdown, with no pi
 * runtime imports or child processes. announce() emits once per finished run;
 * shutdown() suppresses later announcements and cancels active runs.
 */

import type { SubagentCompletedEvent } from "./background-helpers.ts";
import { formatBackgroundFollowUpHeader, summarizeRun } from "./background-helpers.ts";
import type {
	BackgroundRun,
	BackgroundRunRegistry,
	StartBackgroundRunInput,
} from "./background-registry.ts";
import type { SingleResult } from "./results.ts";

export const SUBAGENT_COMPLETED_EVENT = "subagent:completed";
export const BACKGROUND_MESSAGE_TYPE = "subagent.background";
const HEADER_BODY_SEPARATOR = "\n\n";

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
	announce(run: BackgroundRun): void;
	shutdown(): void;
}

export function createBackgroundLifecycle(options: BackgroundLifecycleOptions): BackgroundLifecycle {
	const { sink, clock, registry } = options;
	const controllers = new Map<string, AbortController>();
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
		const header = formatBackgroundFollowUpHeader(run);
		const body = summarizeRun(run);
		sink.sendMessage(
			{
				customType: BACKGROUND_MESSAGE_TYPE,
				content: `${header}${HEADER_BODY_SEPARATOR}${body}`,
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
	};

	return {
		start,
		registerController,
		getController,
		requestCancel,
		recordOutcome,
		announce,
		shutdown,
	};
}
