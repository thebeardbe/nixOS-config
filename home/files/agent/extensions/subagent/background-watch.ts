/**
 * `/subagents watch [runId]`: modal in-pi overlay with live transcript, or
 * rendered transcript lines through the command output in non-TUI modes.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { knownIdsText } from "./background-helpers.ts";
import type { ProgressRenderInput } from "./background-progress.ts";
import { renderProgressLines, truncateLine } from "./background-progress.ts";
import type { BackgroundProgressRuntime } from "./background-progress-runtime.ts";
import type { BackgroundRun, BackgroundRunRegistry } from "./background-registry.ts";

const MS_PER_SECOND = 1000;
const NON_TUI_WIDTH = 120;
const DEFAULT_TERMINAL_ROWS = 24;
const MIN_OVERLAY_HEIGHT = 4;
const OVERLAY_VERTICAL_RESERVE = 2;
const SCROLL_PAGE_LINES = 10;
const KEY_ESCAPE = "\x1b";
const KEY_TAB = "\t";
const KEY_SHIFT_TAB = "\x1b[Z";
const KEY_LEFT = "\x1b[D";
const KEY_RIGHT = "\x1b[C";
const KEY_UP = "\x1b[A";
const KEY_DOWN = "\x1b[B";
const KEY_PAGE_UP = "\x1b[5~";
const KEY_PAGE_DOWN = "\x1b[6~";
const WATCH_HELP_TEXT = "tab/shift+tab: runs  up/down/page: scroll  q/esc: close";

export type WatchSelection = { ok: true; run: BackgroundRun } | { ok: false; message: string };

export function selectWatchRun(registry: BackgroundRunRegistry, requestedRunId?: string): WatchSelection {
	if (requestedRunId) {
		const run = registry.get(requestedRunId);
		if (!run) {
			return {
				ok: false,
				message: `Unknown run id: ${requestedRunId}. Known ids: ${knownIdsText(registry)}`,
			};
		}
		return { ok: true, run };
	}
	const runs = registry.list();
	const run = runs[0];
	if (!run) return { ok: false, message: "No background runs." };
	return { ok: true, run };
}

function elapsedSeconds(run: BackgroundRun, now: number): number {
	const end = run.finishedAt ?? now;
	return Math.max(0, Math.floor((end - run.startedAt) / MS_PER_SECOND));
}

function buildRenderInput(
	run: BackgroundRun,
	progress: BackgroundProgressRuntime | undefined,
	now: number,
	width: number | undefined,
	height: number | undefined,
	scrollOffset: number,
): ProgressRenderInput {
	const tracker = progress?.getTracker(run.id);
	const activity = run.state === "running" ? tracker?.currentActivity : undefined;
	return {
		runId: run.id,
		agents: run.agents,
		state: run.state,
		elapsedSeconds: elapsedSeconds(run, now),
		activity,
		entries: tracker?.entries ?? [],
		width,
		height,
		scrollOffset,
	};
}

export async function handleWatchSubcommand(
	requestedRunId: string | undefined,
	ctx: ExtensionCommandContext,
	registry: BackgroundRunRegistry,
	progress?: BackgroundProgressRuntime,
): Promise<void> {
	const selection = selectWatchRun(registry, requestedRunId);
	if (!selection.ok) {
		ctx.ui.notify(selection.message, requestedRunId ? "warning" : "info");
		return;
	}
	const initialRunId = selection.run.id;

	if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
		const run = registry.get(initialRunId) ?? selection.run;
		const lines = renderProgressLines(
			buildRenderInput(run, progress, Date.now(), NON_TUI_WIDTH, undefined, 0),
		);
		ctx.ui.notify(lines.join("\n"), "info");
		return;
	}

	let currentRunId = initialRunId;
	let scrollOffset = 0;

	await ctx.ui.custom<void>(
		(tui, theme, keybindings, done) => {
			let unsubscribe: (() => void) | undefined;
			let cachedWidth: number | undefined;
			let cachedLines: string[] | undefined;
			let lastWidth = NON_TUI_WIDTH;
			let totalHeight = DEFAULT_TERMINAL_ROWS;

			const invalidate = (): void => {
				cachedWidth = undefined;
				cachedLines = undefined;
			};
			const bindRun = (): void => {
				unsubscribe?.();
				unsubscribe = progress?.subscribe(currentRunId, () => {
					invalidate();
					tui.requestRender();
				});
			};
			const finish = (): void => {
				unsubscribe?.();
				unsubscribe = undefined;
				done(undefined);
			};
			const cycleRuns = (delta: number): void => {
				const runs = registry.list();
				if (runs.length === 0) return;
				const index = runs.findIndex((run) => run.id === currentRunId);
				const nextIndex = index === -1 ? 0 : (index + delta + runs.length) % runs.length;
				currentRunId = runs[nextIndex].id;
				scrollOffset = 0;
				bindRun();
				invalidate();
				tui.requestRender();
			};
			const adjustScroll = (delta: number): void => {
				const run = registry.get(currentRunId);
				if (!run) return;
				const full = renderProgressLines(
					buildRenderInput(run, progress, Date.now(), lastWidth, undefined, 0),
				);
				const visibleHeight = Math.max(1, totalHeight - 1);
				const maxScroll = Math.max(0, full.length - visibleHeight);
				scrollOffset = Math.min(maxScroll, Math.max(0, scrollOffset + delta));
				invalidate();
				tui.requestRender();
			};

			bindRun();

			return {
				render(width: number): readonly string[] {
					if (cachedLines && cachedWidth === width) return cachedLines;
					cachedWidth = width;
					lastWidth = width;
					const rows = tui.terminal?.rows ?? DEFAULT_TERMINAL_ROWS;
					totalHeight = Math.max(MIN_OVERLAY_HEIGHT, rows - OVERLAY_VERTICAL_RESERVE);
					const run = registry.get(currentRunId);
					if (!run) {
						cachedLines = [
							theme.fg(
								"muted",
								truncateLine(`Run ${currentRunId} is no longer available.`, width),
							),
						];
						return cachedLines;
					}
					const lines = renderProgressLines(
						buildRenderInput(
							run,
							progress,
							Date.now(),
							width,
							Math.max(1, totalHeight - 1),
							scrollOffset,
						),
					);
					const styled = lines.map((line, index) => (index === 0 ? theme.fg("accent", line) : line));
					styled.push(theme.fg("dim", truncateLine(WATCH_HELP_TEXT, width)));
					cachedLines = styled;
					return cachedLines;
				},
				handleInput(data: string): void {
					const matches = (action: string): boolean => {
						const matcher = (keybindings as unknown as { matches?: (d: string, a: string) => boolean })
							?.matches;
						return typeof matcher === "function" ? matcher(data, action) : false;
					};
					if (data === "q" || data === KEY_ESCAPE || matches("tui.select.cancel")) {
						finish();
						return;
					}
					if (
						data === KEY_TAB ||
						data === KEY_RIGHT ||
						matches("tui.editor.cursorRight")
					) {
						cycleRuns(1);
						return;
					}
					if (
						data === KEY_SHIFT_TAB ||
						data === KEY_LEFT ||
						matches("tui.editor.cursorLeft")
					) {
						cycleRuns(-1);
						return;
					}
					if (data === KEY_PAGE_UP || matches("tui.select.pageUp")) {
						adjustScroll(SCROLL_PAGE_LINES);
						return;
					}
					if (data === KEY_PAGE_DOWN || matches("tui.select.pageDown")) {
						adjustScroll(-SCROLL_PAGE_LINES);
						return;
					}
					if (data === KEY_UP || matches("tui.select.up")) {
						adjustScroll(1);
						return;
					}
					if (data === KEY_DOWN || matches("tui.select.down")) {
						adjustScroll(-1);
					}
				},
				invalidate,
			};
		},
		{
			overlay: true,
			overlayOptions: { anchor: "center", width: "80%", maxHeight: "85%", margin: 1 },
		},
	);
}
