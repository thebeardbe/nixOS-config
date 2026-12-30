/**
 * Footer status and OSC 7501 program status controller for background runs.
 * Tracks pi's own agent run so background completions never overwrite pi's
 * in-run report, and defers reports so they land after pi settles. Shutdown
 * emits a final done when this controller overrode the program status.
 */

import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { formatActiveRunsMessage, formatSubagentsFooterStatus } from "./background-helpers.ts";
import type { BackgroundRunRegistry } from "./background-registry.ts";
import { writeProgramStatus } from "./program-status.ts";

const FOOTER_STATUS_KEY = "subagents";
const PROGRAM_STATUS_DEFER_MS = 0;

export interface BackgroundStatusController {
	captureContext(ctx: ExtensionToolContext): void;
	setPiAgentActive(active: boolean): void;
	scheduleUpdate(): void;
	onStarted(): void;
	onFinished(): void;
	shutdown(): void;
}

export function createBackgroundStatus(registry: BackgroundRunRegistry): BackgroundStatusController {
	let latestContext: ExtensionToolContext | undefined;
	let piAgentActive = false;
	let overrodeProgramStatus = false;
	let pendingTimer: ReturnType<typeof setTimeout> | undefined;
	let isShutdown = false;

	const updateFooter = (): void => {
		if (isShutdown) return;
		const ui = latestContext?.ui;
		if (!ui || typeof ui.setStatus !== "function") return;
		ui.setStatus(FOOTER_STATUS_KEY, formatSubagentsFooterStatus(registry));
	};

	const applyProgramStatus = (): void => {
		pendingTimer = undefined;
		if (isShutdown) return;
		if (piAgentActive) return;
		const activeRuns = registry.activeRuns();
		if (activeRuns.length > 0) {
			overrodeProgramStatus = writeProgramStatus(
				{
					state: "working",
					app: "pi",
					message: formatActiveRunsMessage(activeRuns),
				},
				latestContext?.mode,
			);
			return;
		}
		if (overrodeProgramStatus) {
			overrodeProgramStatus = false;
			writeProgramStatus({ state: "done", app: "pi" }, latestContext?.mode);
		}
	};

	const scheduleUpdate = (): void => {
		if (isShutdown) return;
		if (pendingTimer !== undefined) clearTimeout(pendingTimer);
		pendingTimer = setTimeout(() => {
			pendingTimer = undefined;
			applyProgramStatus();
		}, PROGRAM_STATUS_DEFER_MS);
	};

	const onStarted = (): void => {
		updateFooter();
		scheduleUpdate();
	};

	const onFinished = (): void => {
		updateFooter();
		scheduleUpdate();
	};

	const shutdown = (): void => {
		if (pendingTimer !== undefined) {
			clearTimeout(pendingTimer);
			pendingTimer = undefined;
		}
		if (overrodeProgramStatus) {
			overrodeProgramStatus = false;
			writeProgramStatus({ state: "done", app: "pi" }, latestContext?.mode);
		}
		isShutdown = true;
	};

	return {
		captureContext: (ctx) => {
			latestContext = ctx;
		},
		setPiAgentActive: (active) => {
			piAgentActive = active;
		},
		scheduleUpdate,
		onStarted,
		onFinished,
		shutdown,
	};
}
