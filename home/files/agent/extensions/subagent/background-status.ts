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
const FOOTER_THROTTLE_MS = 250;

export interface BackgroundStatusOptions {
	activityOf?: (runId: string) => string | undefined;
}

export interface BackgroundStatusController {
	captureContext(ctx: ExtensionToolContext): void;
	setPiAgentActive(active: boolean): void;
	scheduleUpdate(): void;
	onStarted(): void;
	onFinished(): void;
	onActivity(): void;
	shutdown(): void;
}

export function createBackgroundStatus(
	registry: BackgroundRunRegistry,
	options: BackgroundStatusOptions = {},
): BackgroundStatusController {
	let latestContext: ExtensionToolContext | undefined;
	let piAgentActive = false;
	let overrodeProgramStatus = false;
	let pendingTimer: ReturnType<typeof setTimeout> | undefined;
	let footerTimer: ReturnType<typeof setTimeout> | undefined;
	let lastFooterUpdate = 0;
	let isShutdown = false;

	const clearFooterTimer = (): void => {
		if (footerTimer === undefined) return;
		clearTimeout(footerTimer);
		footerTimer = undefined;
	};

	const updateFooter = (): void => {
		clearFooterTimer();
		lastFooterUpdate = Date.now();
		if (isShutdown) return;
		const ui = latestContext?.ui;
		if (!ui || typeof ui.setStatus !== "function") return;
		ui.setStatus(FOOTER_STATUS_KEY, formatSubagentsFooterStatus(registry, options.activityOf));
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

	const onActivity = (): void => {
		if (isShutdown) return;
		const elapsed = Date.now() - lastFooterUpdate;
		if (elapsed >= FOOTER_THROTTLE_MS) {
			updateFooter();
			return;
		}
		if (footerTimer !== undefined) return;
		footerTimer = setTimeout(() => {
			footerTimer = undefined;
			updateFooter();
		}, FOOTER_THROTTLE_MS - elapsed);
	};

	const shutdown = (): void => {
		if (pendingTimer !== undefined) {
			clearTimeout(pendingTimer);
			pendingTimer = undefined;
		}
		clearFooterTimer();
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
		onActivity,
		shutdown,
	};
}
