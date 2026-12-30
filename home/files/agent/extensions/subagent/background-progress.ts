/**
 * Pure progress tracker, formatting and width-aware render helpers for
 * background subagent runs. No pi, fs or process dependencies, so the live
 * overlay, the JSONL log reader and the herdr mirror can share one model.
 */

export const MAX_PROGRESS_ENTRIES = 400;
export const MAX_PROGRESS_ENTRY_CHARS = 200;
export const MAX_PROGRESS_SNIPPET_CHARS = 160;
const DEFAULT_RENDER_WIDTH = 100;
const MAX_ARGS_SHOWN = 2;
const BASH_TOOL = "bash";
const PATH_TOOLS = new Set(["read", "write", "edit"]);
const WRITING_RESPONSE_ACTIVITY = "writing response";
const ELLIPSIS = "…";
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]+/g;

export type ProgressEvent =
	| { type: "tool_start"; tool: string; summary: string }
	| { type: "tool_end"; tool: string; ok: boolean; durationMs?: number; text: string }
	| { type: "assistant_text"; text: string };

export type ProgressEntryKind = "state" | "tool_start" | "tool_end" | "assistant";
export interface ProgressEntry {
	kind: ProgressEntryKind;
	text: string;
}

export type ProgressTrackerState = "idle" | "running" | "completed" | "failed" | "cancelled";
export type ProgressTerminalState = "completed" | "failed" | "cancelled";

export interface ProgressTrackerOptions {
	maxEntries?: number;
}

export interface ProgressTracker {
	readonly entries: readonly ProgressEntry[];
	readonly currentActivity: string | undefined;
	readonly state: ProgressTrackerState;
	start(): void;
	append(event: ProgressEvent): void;
	finish(state: ProgressTerminalState, outcome?: string): void;
	trim(maxEntries?: number): void;
}

export interface ProgressRenderInput {
	runId: string;
	mode?: string;
	agents: readonly string[];
	state: string;
	elapsedSeconds: number;
	activity?: string;
	entries: readonly ProgressEntry[];
	width?: number;
	height?: number;
	scrollOffset?: number;
}

export function sanitizeTerminalText(text: string): string {
	return text.replace(CONTROL_CHARACTERS, " ");
}

export function collapseWhitespace(text: string): string {
	return sanitizeTerminalText(text).replace(/\s+/g, " ").trim();
}

export function truncateProgressText(text: string, maxChars = MAX_PROGRESS_ENTRY_CHARS): string {
	const clean = collapseWhitespace(text);
	if (maxChars <= 0) return "";
	if (clean.length <= maxChars) return clean;
	if (maxChars === 1) return ELLIPSIS;
	return `${clean.slice(0, maxChars - 1)}${ELLIPSIS}`;
}

function stringifyArg(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

export function formatToolSummary(toolName: string, args: unknown): string {
	const tool = toolName.trim() || "tool";
	if (typeof args === "string") return truncateProgressText(`${tool}: ${args}`);
	if (args && typeof args === "object" && !Array.isArray(args)) {
		const record = args as Record<string, unknown>;
		if (tool === BASH_TOOL && typeof record.command === "string") {
			return truncateProgressText(`${tool}: ${record.command}`);
		}
		const pathValue = record.path ?? record.file_path;
		if (PATH_TOOLS.has(tool) && typeof pathValue === "string") {
			return truncateProgressText(`${tool}: ${pathValue}`);
		}
		const pairs: string[] = [];
		for (const [key, value] of Object.entries(record)) {
			if (value === undefined) continue;
			if (pairs.length >= MAX_ARGS_SHOWN) break;
			pairs.push(`${key}=${stringifyArg(value)}`);
		}
		if (pairs.length > 0) return truncateProgressText(`${tool}: ${pairs.join(", ")}`);
	}
	return truncateProgressText(tool);
}

function firstNonEmptyLine(text: string): string {
	for (const line of text.split(/\r?\n/)) {
		const clean = collapseWhitespace(line);
		if (clean) return clean;
	}
	return "";
}

function extractTextFromResult(result: unknown): string {
	if (typeof result === "string") return result;
	if (!result || typeof result !== "object") return "";
	const record = result as { content?: unknown; text?: unknown };
	if (typeof record.text === "string") return record.text;
	if (!Array.isArray(record.content)) return "";
	const texts: string[] = [];
	for (const part of record.content) {
		if (!part || typeof part !== "object") continue;
		const text = (part as { text?: unknown }).text;
		if (typeof text === "string") texts.push(text);
	}
	return texts.join("\n");
}

function extractAssistantText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const typed = part as { type?: unknown; text?: unknown };
		if (typed.type === "text" && typeof typed.text === "string") texts.push(typed.text);
	}
	return texts.join("\n");
}

export function createToolStartEvent(toolName: string, args: unknown): ProgressEvent {
	return { type: "tool_start", tool: toolName, summary: formatToolSummary(toolName, args) };
}

export function createToolEndEvent(input: {
	toolName: string;
	isError?: boolean;
	durationMs?: number;
	result?: unknown;
}): ProgressEvent {
	const snippet = truncateProgressText(
		firstNonEmptyLine(extractTextFromResult(input.result)),
		MAX_PROGRESS_SNIPPET_CHARS,
	);
	const event = {
		type: "tool_end" as const,
		tool: input.toolName,
		ok: !input.isError,
		text: snippet,
	};
	if (typeof input.durationMs === "number" && Number.isFinite(input.durationMs)) {
		return { ...event, durationMs: Math.max(0, input.durationMs) };
	}
	return event;
}

export function createAssistantTextEvent(message: unknown): ProgressEvent | undefined {
	const snippet = truncateProgressText(
		firstNonEmptyLine(extractAssistantText(message)),
		MAX_PROGRESS_SNIPPET_CHARS,
	);
	return snippet ? { type: "assistant_text", text: snippet } : undefined;
}

export function appendProgressEntry(
	entries: ProgressEntry[],
	entry: ProgressEntry,
	maxEntries = MAX_PROGRESS_ENTRIES,
): void {
	entries.push(entry);
	trimProgressEntries(entries, maxEntries);
}

export function trimProgressEntries(entries: ProgressEntry[], maxEntries = MAX_PROGRESS_ENTRIES): void {
	const limit = Math.max(1, Math.floor(maxEntries));
	if (entries.length > limit) entries.splice(0, entries.length - limit);
}

function formatDuration(durationMs: number): string {
	if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
	return `${(durationMs / 1000).toFixed(1)}s`;
}

function formatToolEndEntry(event: Extract<ProgressEvent, { type: "tool_end" }>): string {
	const status = event.ok ? "ok" : "error";
	const duration = typeof event.durationMs === "number" ? ` ${formatDuration(event.durationMs)}` : "";
	const snippet = event.text ? `: ${event.text}` : "";
	return `${event.tool} ${status}${duration}${snippet}`;
}

export function createProgressTracker(options: ProgressTrackerOptions = {}): ProgressTracker {
	const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? MAX_PROGRESS_ENTRIES));
	const transcript: ProgressEntry[] = [];
	let activity: string | undefined;
	let currentState: ProgressTrackerState = "idle";

	const appendEntry = (kind: ProgressEntryKind, text: string): void => {
		appendProgressEntry(
			transcript,
			{ kind, text: truncateProgressText(text, MAX_PROGRESS_ENTRY_CHARS) },
			maxEntries,
		);
	};

	return {
		get entries(): readonly ProgressEntry[] {
			return transcript;
		},
		get currentActivity(): string | undefined {
			return activity;
		},
		get state(): ProgressTrackerState {
			return currentState;
		},
		start(): void {
			if (currentState !== "idle") return;
			currentState = "running";
			activity = WRITING_RESPONSE_ACTIVITY;
			appendEntry("state", "started");
		},
		append(event: ProgressEvent): void {
			if (currentState !== "running") return;
			if (event.type === "tool_start") {
				activity = event.summary || event.tool;
				appendEntry("tool_start", event.summary || event.tool);
				return;
			}
			if (event.type === "tool_end") {
				activity = WRITING_RESPONSE_ACTIVITY;
				appendEntry("tool_end", formatToolEndEntry(event));
				return;
			}
			activity = WRITING_RESPONSE_ACTIVITY;
			if (event.text) appendEntry("assistant", event.text);
		},
		finish(finishState: ProgressTerminalState, outcome?: string): void {
			if (currentState !== "running") return;
			currentState = finishState;
			activity = undefined;
			const text = outcome && outcome !== finishState ? `${finishState}: ${outcome}` : finishState;
			appendEntry("state", text);
		},
		trim(limit?: number): void {
			trimProgressEntries(transcript, limit ?? maxEntries);
		},
	};
}

export function truncateLine(text: string, width: number): string {
	const max = Math.max(1, Math.floor(width));
	const clean = collapseWhitespace(text);
	if (clean.length <= max) return clean;
	if (max === 1) return ELLIPSIS;
	return `${clean.slice(0, max - 1)}${ELLIPSIS}`;
}

export function wrapText(text: string, width: number): string[] {
	const clean = collapseWhitespace(text);
	const max = Math.max(1, Math.floor(width));
	if (!clean) return [""];
	const lines: string[] = [];
	let current = "";
	for (const word of clean.split(" ")) {
		if (current.length > 0 && current.length + 1 + word.length <= max) {
			current += ` ${word}`;
			continue;
		}
		if (current.length > 0) {
			lines.push(current);
			current = "";
		}
		let rest = word;
		while (rest.length > max) {
			lines.push(rest.slice(0, max));
			rest = rest.slice(max);
		}
		current = rest;
	}
	if (current.length > 0 || lines.length === 0) lines.push(current);
	return lines;
}

export function formatProgressHeader(input: ProgressRenderInput): string {
	const agents = input.agents.length > 0 ? input.agents.join(", ") : "unknown";
	const elapsed = Math.max(0, Math.floor(Number.isFinite(input.elapsedSeconds) ? input.elapsedSeconds : 0));
	const parts = [input.runId];
	if (input.mode) parts.push(input.mode);
	parts.push(agents, input.state, `${elapsed}s`);
	if (input.activity) parts.push(input.activity);
	return parts.join(" | ");
}

export function renderProgressLines(input: ProgressRenderInput): string[] {
	const width = Math.max(1, Math.floor(input.width ?? DEFAULT_RENDER_WIDTH));
	const headerLines = wrapText(formatProgressHeader(input), width);
	const entryLines: string[] = [];
	for (const entry of input.entries) {
		for (const line of wrapText(entry.text, width)) entryLines.push(line);
	}
	const height =
		input.height === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(input.height));
	let rendered: string[];
	if (height === 0) {
		rendered = [];
	} else if (!Number.isFinite(height)) {
		rendered = [...headerLines, ...entryLines];
	} else if (headerLines.length >= height) {
		rendered = headerLines.slice(0, height);
	} else {
		const available = height - headerLines.length;
		const scroll = Math.max(0, Math.floor(input.scrollOffset ?? 0));
		const end = Math.max(0, entryLines.length - scroll);
		const start = Math.max(0, end - available);
		rendered = [...headerLines, ...entryLines.slice(start, end)];
	}
	return rendered.map(sanitizeTerminalText);
}
