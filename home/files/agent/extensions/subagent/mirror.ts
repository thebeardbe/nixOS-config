/**
 * Read-only herdr terminal mirror for one background run. Polls the run's
 * progress log incrementally, renders the shared transcript frame, and
 * reports OSC 7501 working/done to herdr-core.
 */

import { realpathSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	renderProgressLines,
	sanitizeTerminalText,
	wrapText,
} from "./background-progress.ts";
import {
	PROGRESS_LOG_ID_PATTERN,
	createIncrementalProgressLogReader,
	parseProgressLog,
	progressLogPath,
	type ParsedProgressLog,
} from "./background-progress-log.ts";
import { writeProgramStatus } from "./program-status.ts";

export { createIncrementalProgressLogReader, parseProgressLog };
export type { ParsedProgressLog };

const POLL_INTERVAL_MS = 300;
const REDRAW_INTERVAL_MS = 1_000;
const LOG_WAIT_TIMEOUT_MS = 10_000;
const FINISHED_GRACE_MS = 2_000;
const MS_PER_SECOND = 1_000;
const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;
const CLEAR_SCREEN_HOME = "\x1b[2J\x1b[H";
const EXIT_FAILURE = 1;
const EXIT_SUCCESS = 0;
const MIRROR_APP = "pi-subagent";
const USAGE = "usage: mirror.ts <instanceId> <runId>\n";
export const MIRROR_MAX_MS_ENV = "SUBAGENTS_MIRROR_MAX_MS";
export const MIRROR_STALL_MS_ENV = "SUBAGENTS_MIRROR_STALL_MS";
export const DEFAULT_MIRROR_MAX_MS = 2 * 60 * 60 * 1_000;
export const DEFAULT_MIRROR_STALL_MS = 60 * 60 * 1_000;

export interface MirrorFrameInput {
	log: ParsedProgressLog;
	now: number;
	width?: number;
	height?: number;
}

export interface MirrorTimeouts {
	maxMs: number;
	stallMs: number;
}

export type MirrorTimeoutReason = "max-lifetime" | "stall";

export interface MirrorTimeoutInput {
	now: number;
	startedAt: number;
	lastGrowthAt: number;
	maxMs: number;
	stallMs: number;
}

function readPositiveMs(value: string | undefined, fallback: number): number {
	if (!value) return fallback;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveMirrorTimeouts(env: NodeJS.ProcessEnv = process.env): MirrorTimeouts {
	return {
		maxMs: readPositiveMs(env[MIRROR_MAX_MS_ENV], DEFAULT_MIRROR_MAX_MS),
		stallMs: readPositiveMs(env[MIRROR_STALL_MS_ENV], DEFAULT_MIRROR_STALL_MS),
	};
}

export function mirrorTimeoutReason(input: MirrorTimeoutInput): MirrorTimeoutReason | undefined {
	if (input.now - input.startedAt >= input.maxMs) return "max-lifetime";
	if (input.now - input.lastGrowthAt >= input.stallMs) return "stall";
	return undefined;
}

export function renderMirrorFrame(input: MirrorFrameInput): string[] {
	const { log } = input;
	const end = log.finishedAt ?? input.now;
	const elapsedSeconds = Math.max(0, Math.floor((end - log.startedAt) / MS_PER_SECOND));
	const activity = log.state === "running" ? log.currentActivity : undefined;
	return renderProgressLines({
		runId: log.runId,
		mode: log.mode,
		agents: log.agents,
		state: log.state,
		elapsedSeconds,
		activity,
		entries: log.entries,
		width: input.width,
		height: input.height,
	});
}

function terminalSize(): { columns: number; rows: number } {
	const stream = process.stdout as NodeJS.WriteStream & { columns?: number; rows?: number };
	const columns =
		typeof stream.columns === "number" && stream.columns > 0 ? stream.columns : DEFAULT_COLUMNS;
	const rows = typeof stream.rows === "number" && stream.rows > 0 ? stream.rows : DEFAULT_ROWS;
	return { columns, rows };
}

function statusMessageFor(runId: string, agents: readonly string[]): string {
	return agents.length > 0 ? `${runId} ${agents.join("+")}` : runId;
}

function main(): void {
	const instanceId = process.argv[2];
	const runId = process.argv[3];
	if (!instanceId || !runId) {
		process.stderr.write(USAGE);
		process.exitCode = EXIT_FAILURE;
		return;
	}
	if (!PROGRESS_LOG_ID_PATTERN.test(instanceId)) {
		process.stderr.write(`mirror.ts: invalid instanceId (expected [A-Za-z0-9_-]+)\n${USAGE}`);
		process.exitCode = EXIT_FAILURE;
		return;
	}
	if (!PROGRESS_LOG_ID_PATTERN.test(runId)) {
		process.stderr.write(`mirror.ts: invalid runId (expected [A-Za-z0-9_-]+)\n${USAGE}`);
		process.exitCode = EXIT_FAILURE;
		return;
	}

	const logPath = progressLogPath(instanceId, runId);
	const reader = createIncrementalProgressLogReader(logPath);
	const timeouts = resolveMirrorTimeouts();
	const startedAt = Date.now();
	const waitStartedAt = startedAt;
	let lastGrowthAt = startedAt;
	let lastDrawAt = 0;
	let statusMessage = "";
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	let doneEmitted = false;
	let stopping = false;

	const emitDone = (): void => {
		if (doneEmitted) return;
		doneEmitted = true;
		writeProgramStatus({ state: "done", app: MIRROR_APP }, "tui");
	};
	const stopPolling = (): void => {
		if (pollTimer === undefined) return;
		clearInterval(pollTimer);
		pollTimer = undefined;
	};
	const exitWith = (code: number, message?: string): void => {
		if (stopping) return;
		stopping = true;
		stopPolling();
		if (graceTimer !== undefined) {
			clearTimeout(graceTimer);
			graceTimer = undefined;
		}
		if (message) {
			const safeLines = message.split("\n").map(sanitizeTerminalText);
			process.stdout.write(`${CLEAR_SCREEN_HOME}${safeLines.join("\n")}\n`);
		}
		emitDone();
		process.exit(code);
	};
	process.on("SIGINT", () => exitWith(EXIT_SUCCESS));
	process.on("SIGTERM", () => exitWith(EXIT_SUCCESS));

	const setWorking = (agents?: readonly string[]): void => {
		const message = statusMessageFor(runId, agents ?? []);
		if (message === statusMessage) return;
		statusMessage = message;
		writeProgramStatus({ state: "working", app: MIRROR_APP, message }, "tui");
	};
	const drawLines = (lines: readonly string[]): void => {
		const safeLines = lines.map(sanitizeTerminalText);
		process.stdout.write(`${CLEAR_SCREEN_HOME}${safeLines.join("\n")}\n`);
	};
	const renderWaiting = (now: number, errorMessage?: string): void => {
		const { columns } = terminalSize();
		const elapsedSeconds = Math.floor((now - waitStartedAt) / MS_PER_SECOND);
		const text = errorMessage
			? `Progress log error: ${errorMessage} (${logPath})`
			: `Waiting for progress log: ${logPath} (${elapsedSeconds}s)`;
		drawLines(wrapText(text, columns));
	};
	const failWait = (detail: string): void => {
		const { columns } = terminalSize();
		exitWith(EXIT_FAILURE, wrapText(`Mirror failed: ${detail} (${logPath})`, columns).join("\n"));
	};
	const failTimeout = (reason: MirrorTimeoutReason): void => {
		const { columns } = terminalSize();
		const detail =
			reason === "max-lifetime"
				? `maximum lifetime reached (${timeouts.maxMs}ms)`
				: `progress log stalled for ${timeouts.stallMs}ms`;
		exitWith(EXIT_FAILURE, wrapText(`Mirror stopped: ${detail} (${logPath})`, columns).join("\n"));
	};

	const poll = (): void => {
		if (stopping) return;
		const now = Date.now();
		const timeout = mirrorTimeoutReason({
			now,
			startedAt,
			lastGrowthAt,
			maxMs: timeouts.maxMs,
			stallMs: timeouts.stallMs,
		});
		if (timeout) {
			failTimeout(timeout);
			return;
		}
		const read = reader.read();
		if (!read.ok) {
			if (now - waitStartedAt >= LOG_WAIT_TIMEOUT_MS) {
				failWait(`progress log read error: ${read.message}`);
				return;
			}
			if (now - lastDrawAt >= REDRAW_INTERVAL_MS) {
				renderWaiting(now, read.message);
				lastDrawAt = now;
			}
			return;
		}
		if (read.missing) {
			if (now - waitStartedAt >= LOG_WAIT_TIMEOUT_MS) {
				failWait(`progress log not found after ${Math.round(LOG_WAIT_TIMEOUT_MS / MS_PER_SECOND)}s`);
				return;
			}
			if (now - lastDrawAt >= REDRAW_INTERVAL_MS) {
				renderWaiting(now);
				lastDrawAt = now;
			}
			return;
		}
		if (read.changed) lastGrowthAt = now;
		const parsed = read.log;
		if (!parsed) {
			if (now - waitStartedAt >= LOG_WAIT_TIMEOUT_MS) {
				failWait("progress log has no readable start line");
				return;
			}
			if (now - lastDrawAt >= REDRAW_INTERVAL_MS) {
				renderWaiting(now);
				lastDrawAt = now;
			}
			return;
		}
		if (parsed.runId !== runId) {
			failWait(`progress log belongs to run ${parsed.runId}, not ${runId}`);
			return;
		}
		if (parsed.instanceId !== undefined && parsed.instanceId !== instanceId) {
			failWait(`progress log belongs to instance ${parsed.instanceId}, not ${instanceId}`);
			return;
		}
		if (parsed.state === "running") setWorking(parsed.agents);
		const { columns, rows } = terminalSize();
		if (parsed.state !== "running") {
			drawLines(renderMirrorFrame({ log: parsed, now, width: columns, height: rows }));
			lastDrawAt = now;
			stopPolling();
			emitDone();
			graceTimer = setTimeout(() => {
				graceTimer = undefined;
				exitWith(EXIT_SUCCESS);
			}, FINISHED_GRACE_MS);
			return;
		}
		if (!read.changed && now - lastDrawAt < REDRAW_INTERVAL_MS) return;
		drawLines(renderMirrorFrame({ log: parsed, now, width: columns, height: rows }));
		lastDrawAt = now;
	};

	pollTimer = setInterval(poll, POLL_INTERVAL_MS);
	poll();
}

function resolveRealPath(value: string): string {
	try {
		return realpathSync(value);
	} catch {
		return path.resolve(value);
	}
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	return resolveRealPath(entry) === resolveRealPath(fileURLToPath(import.meta.url));
}

if (isMainModule()) main();
