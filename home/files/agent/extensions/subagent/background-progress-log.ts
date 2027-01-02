/**
 * Per-run JSONL progress log under /tmp/pi-subagents/<instanceId>-<runId>.jsonl.
 * Synchronous, best-effort writes; the first failure warns once and disables
 * further writes. Past MAX_PROGRESS_LOG_LINES the log is atomically rewritten
 * to the start line plus the most recent PROGRESS_LOG_KEEP_LINES lines.
 */

import * as fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
	createProgressTracker,
	type ProgressEntry,
	type ProgressEvent,
	type ProgressTrackerState,
} from "./background-progress.ts";
import {
	PROGRESS_LOG_DIR,
	PROGRESS_LOG_ID_PATTERN,
	cleanupOldProgressLogs,
	progressLogPath,
} from "./background-progress-path.ts";

export { PROGRESS_LOG_DIR, PROGRESS_LOG_ID_PATTERN, cleanupOldProgressLogs, progressLogPath };
export const MAX_PROGRESS_LOG_LINES = 800;
export const PROGRESS_LOG_KEEP_LINES = 400;

export interface ProgressLogStart {
	instanceId: string;
	runId: string;
	mode: string;
	agents: string[];
	cwd: string;
	startedAt: number;
}

export interface ProgressLog {
	readonly path: string;
	appendEvent(event: ProgressEvent, timestamp: number): void;
	finish(state: string, finishedAt: number): void;
}

export interface ParsedProgressLog {
	runId: string;
	instanceId?: string;
	mode: string;
	agents: string[];
	cwd: string;
	startedAt: number;
	state: ProgressTrackerState;
	finishedAt?: number;
	entries: readonly ProgressEntry[];
	currentActivity?: string;
}

interface StartRecord {
	runId: string;
	instanceId?: string;
	mode: string;
	agents: string[];
	cwd: string;
	startedAt: number;
}

export interface ProgressLogParser {
	consumeLine(raw: string): void;
	result(): ParsedProgressLog | undefined;
}

export type ProgressLogRead =
	| { ok: true; missing: true; changed: boolean }
	| { ok: true; missing: false; changed: boolean; log?: ParsedProgressLog }
	| { ok: false; message: string };

export interface IncrementalProgressLogReader {
	read(): ProgressLogRead;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonLine(line: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(line);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function parseStartRecord(record: Record<string, unknown>): StartRecord | undefined {
	const { instanceId, runId, mode, agents, cwd, startedAt } = record;
	if (
		(instanceId !== undefined && typeof instanceId !== "string") ||
		typeof runId !== "string" ||
		typeof mode !== "string" ||
		!Array.isArray(agents) ||
		!agents.every((agent) => typeof agent === "string") ||
		typeof startedAt !== "number" ||
		!Number.isFinite(startedAt)
	) {
		return undefined;
	}
	return {
		runId, ...(typeof instanceId === "string" ? { instanceId } : {}),
		mode,
		agents: [...agents] as string[],
		cwd: typeof cwd === "string" ? cwd : "",
		startedAt,
	};
}

function isTerminalState(value: unknown): value is ProgressTrackerState {
	return value === "completed" || value === "failed" || value === "cancelled";
}

function parseEvent(record: Record<string, unknown>): ProgressEvent | undefined {
	if (record.type === "tool_start") {
		if (typeof record.tool !== "string" || typeof record.summary !== "string") return undefined;
		return { type: "tool_start", tool: record.tool, summary: record.summary };
	}
	if (record.type === "tool_end") {
		if (
			typeof record.tool !== "string" ||
			typeof record.ok !== "boolean" ||
			typeof record.text !== "string"
		) {
			return undefined;
		}
		const event: ProgressEvent = {
			type: "tool_end",
			tool: record.tool,
			ok: record.ok,
			text: record.text,
		};
		if (typeof record.durationMs === "number" && Number.isFinite(record.durationMs)) {
			return { ...event, durationMs: record.durationMs };
		}
		return event;
	}
	if (record.type === "assistant_text") {
		if (typeof record.text !== "string") return undefined;
		return { type: "assistant_text", text: record.text };
	}
	return undefined;
}

export function createProgressLogParser(): ProgressLogParser {
	const tracker = createProgressTracker();
	let start: StartRecord | undefined;
	let finishedState: ProgressTrackerState | undefined;
	let finishedAt: number | undefined;

	return {
		consumeLine(raw: string): void {
			const line = raw.trim();
			if (!line) return;
			const record = parseJsonLine(line);
			if (!record) return;
			if (!start) {
				const parsedStart = parseStartRecord(record);
				if (parsedStart) {
					start = parsedStart;
					tracker.start();
				}
				return;
			}
			if (typeof record.type === "string") {
				const event = parseEvent(record);
				if (event) tracker.append(event);
				return;
			}
			if (isTerminalState(record.state)) {
				tracker.finish(record.state);
				finishedState = record.state;
				finishedAt =
					typeof record.finishedAt === "number" && Number.isFinite(record.finishedAt)
						? record.finishedAt
						: undefined;
			}
		},
		result(): ParsedProgressLog | undefined {
			if (!start) return undefined;
			return {
				runId: start.runId,
				...(start.instanceId !== undefined ? { instanceId: start.instanceId } : {}),
				mode: start.mode,
				agents: start.agents,
				cwd: start.cwd, startedAt: start.startedAt,
				state: finishedState ?? tracker.state,
				...(finishedAt !== undefined ? { finishedAt } : {}),
				entries: tracker.entries,
				currentActivity: tracker.currentActivity,
			};
		},
	};
}

export function parseProgressLog(content: string): ParsedProgressLog | undefined {
	const parser = createProgressLogParser();
	for (const raw of content.split(/\r?\n/)) parser.consumeLine(raw);
	return parser.result();
}

export function createIncrementalProgressLogReader(filePath: string): IncrementalProgressLogReader {
	let initialized = false;
	let identity = "";
	let lastSize = 0;
	let offset = 0;
	let partial = "";
	let parser = createProgressLogParser();
	let decoder = new StringDecoder("utf8");

	const resetParser = (): void => {
		parser = createProgressLogParser();
		partial = "";
		offset = 0;
		decoder = new StringDecoder("utf8");
	};

	const consumeChunk = (text: string): void => {
		partial += text;
		let newlineIndex = partial.indexOf("\n");
		while (newlineIndex !== -1) {
			const line = partial.slice(0, newlineIndex);
			partial = partial.slice(newlineIndex + 1);
			parser.consumeLine(line);
			newlineIndex = partial.indexOf("\n");
		}
	};

	return {
		read(): ProgressLogRead {
			let fd: number;
			try {
				fd = fs.openSync(filePath, "r");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					const wasInitialized = initialized;
					if (wasInitialized) {
						initialized = false;
						identity = "";
						lastSize = 0;
						resetParser();
					}
					return { ok: true, missing: true, changed: wasInitialized };
				}
				return { ok: false, message: errorMessage(error) };
			}
			try {
				let stat: fs.Stats;
				try {
					stat = fs.fstatSync(fd);
				} catch (error) {
					return { ok: false, message: errorMessage(error) };
				}
				let changed = false;
				const nextIdentity = `${stat.dev}:${stat.ino}`;
				if (!initialized) {
					initialized = true;
					identity = nextIdentity;
					resetParser();
					changed = true;
				} else if (nextIdentity !== identity || stat.size < lastSize) {
					identity = nextIdentity;
					resetParser();
					changed = true;
				}
				lastSize = stat.size;
				if (stat.size > offset) {
					const length = stat.size - offset;
					const buffer = Buffer.alloc(length);
					let bytesRead = 0;
					try {
						bytesRead = fs.readSync(fd, buffer, 0, length, offset);
					} catch (error) {
						return { ok: false, message: errorMessage(error) };
					}
					offset += bytesRead;
					if (bytesRead > 0) {
						consumeChunk(decoder.write(buffer.subarray(0, bytesRead)));
						changed = true;
					}
				}
				return { ok: true, missing: false, changed, log: parser.result() };
			} finally {
				fs.closeSync(fd);
			}
		},
	};
}

export function createProgressLog(
	start: ProgressLogStart,
	warn: (message: string) => void,
): ProgressLog {
	const filePath = progressLogPath(start.instanceId, start.runId);
	const startLine = JSON.stringify({
		runId: start.runId,
		instanceId: start.instanceId,
		mode: start.mode,
		agents: start.agents,
		cwd: start.cwd,
		startedAt: start.startedAt,
	});
	let disabled = false;
	let rewriteDisabled = false;
	let lineCount = 0;
	const recentLines: string[] = [];

	const fail = (error: unknown): void => {
		if (disabled) return;
		disabled = true;
		warn(
			`Background run ${start.runId}: progress log write failed (${errorMessage(error)}); continuing without a progress log.`,
		);
	};

	try {
		fs.mkdirSync(PROGRESS_LOG_DIR, { recursive: true });
	} catch (error) {
		fail(error);
	}

	const append = (line: string): boolean => {
		if (disabled) return false;
		try {
			fs.appendFileSync(filePath, `${line}\n`, "utf8");
			return true;
		} catch (error) {
			fail(error);
			return false;
		}
	};

	const rewrite = (): void => {
		if (disabled || rewriteDisabled) return;
		const tmpPath = `${filePath}.${process.pid}.tmp`;
		try {
			fs.writeFileSync(tmpPath, `${[startLine, ...recentLines].join("\n")}\n`, "utf8");
			fs.renameSync(tmpPath, filePath);
			lineCount = 1 + recentLines.length;
		} catch (error) {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// Best effort: the temp file may never have been created.
			}
			rewriteDisabled = true;
			warn(
				`Background run ${start.runId}: progress log rewrite failed (${errorMessage(error)}); continuing without log compaction.`,
			);
		}
	};

	const writeLine = (line: object): void => {
		if (disabled) return;
		const serialized = JSON.stringify(line);
		if (!append(serialized)) return;
		lineCount += 1;
		recentLines.push(serialized);
		if (recentLines.length > PROGRESS_LOG_KEEP_LINES) recentLines.shift();
		if (lineCount > MAX_PROGRESS_LOG_LINES) rewrite();
	};

	if (append(startLine)) lineCount = 1;

	return {
		path: filePath,
		appendEvent: (event, timestamp) => writeLine({ ...event, timestamp }),
		finish: (state, finishedAt) => writeLine({ state, finishedAt }),
	};
}
