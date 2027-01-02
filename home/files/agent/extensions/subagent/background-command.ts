/**
 * Human-facing `/subagents` command: lists background runs, shows one run's
 * status or summary, opens `/subagents watch`, and completes arguments.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { knownIdsText, summarizeRun } from "./background-helpers.ts";
import type { BackgroundProgressRuntime } from "./background-progress-runtime.ts";
import { formatHerdrMirrorHint, type BackgroundRunRegistry } from "./background-registry.ts";
import { handleWatchSubcommand } from "./background-watch.ts";

const SUBAGENTS_COMMAND = "subagents";
const USAGE_HINT =
	"Usage: /subagents, /subagents <runId>, /subagents watch|view|show [runId], /subagents <runId> watch|view|show";

export interface SubagentsCompletionItem {
	value: string;
	label: string;
	description?: string;
}

export interface SubagentsRunSummary {
	id: string;
	state: string;
	agents: readonly string[];
}

export type SubagentsCompletionSource =
	| readonly SubagentsRunSummary[]
	| { list(): readonly SubagentsRunSummary[] };

const WATCH_ACTION_COMPLETIONS: readonly SubagentsCompletionItem[] = [
	{ value: "watch", label: "watch", description: "Open the live viewer for a run" },
	{ value: "view", label: "view", description: "Open the live viewer for a run (alias of watch)" },
	{ value: "show", label: "show", description: "Open the live viewer for a run (alias of watch)" },
];
const WATCH_ACTIONS = new Set(WATCH_ACTION_COMPLETIONS.map((item) => item.value));

export type SubagentsCommandAction =
	| { type: "list" }
	| { type: "watch"; runId?: string }
	| { type: "run"; runId: string };

function runList(runs: SubagentsCompletionSource): readonly SubagentsRunSummary[] {
	return "list" in runs ? runs.list() : runs;
}

function describeCompletionRun(run: SubagentsRunSummary): string {
	const agents = run.agents.length > 0 ? run.agents.join(", ") : "unknown";
	const label = run.agents.length === 1 ? "agent" : "agents";
	return `${run.state} | ${label}: ${agents}`;
}

function actionCompletions(prefix: string, fixedPrefix = ""): SubagentsCompletionItem[] {
	const normalized = prefix.toLowerCase();
	return WATCH_ACTION_COMPLETIONS.filter((item) => item.value.startsWith(normalized)).map((item) => {
		const value = fixedPrefix ? `${fixedPrefix} ${item.value}` : item.value;
		return { ...item, value, label: value };
	});
}

function runCompletions(
	runs: readonly SubagentsRunSummary[],
	prefix: string,
	fixedPrefix = "",
): SubagentsCompletionItem[] {
	return runs
		.filter((run) => run.id.startsWith(prefix))
		.map((run) => {
			const value = fixedPrefix ? `${fixedPrefix} ${run.id}` : run.id;
			return { value, label: value, description: describeCompletionRun(run) };
		});
}

function nonEmptyOrNull(items: SubagentsCompletionItem[]): SubagentsCompletionItem[] | null {
	return items.length > 0 ? items : null;
}

export function completeSubagentsArgs(
	argumentPrefix: string,
	runs: SubagentsCompletionSource,
): SubagentsCompletionItem[] | null {
	const availableRuns = runList(runs);
	const trimmed = argumentPrefix.trim();
	const tokens = trimmed === "" ? [] : trimmed.split(/\s+/);
	const trailingSpace = /\s$/.test(argumentPrefix);

	if (tokens.length === 0) {
		return [...actionCompletions(""), ...runCompletions(availableRuns, "")];
	}
	if (tokens.length === 1) {
		const [token] = tokens;
		if (trailingSpace) {
			if (WATCH_ACTIONS.has(token)) {
				return nonEmptyOrNull(runCompletions(availableRuns, "", token));
			}
			if (availableRuns.some((run) => run.id === token)) {
				return nonEmptyOrNull(actionCompletions("", token));
			}
			return null;
		}
		return nonEmptyOrNull([
			...actionCompletions(token),
			...runCompletions(availableRuns, token),
		]);
	}
	if (tokens.length === 2 && !trailingSpace) {
		const [first, second] = tokens;
		if (WATCH_ACTIONS.has(first)) {
			return nonEmptyOrNull(runCompletions(availableRuns, second, first));
		}
		if (availableRuns.some((run) => run.id === first)) {
			return nonEmptyOrNull(actionCompletions(second, first));
		}
	}
	return null;
}

export function parseSubagentsArgs(rawArgs: string): SubagentsCommandAction {
	const trimmed = rawArgs.trim();
	const tokens = trimmed.split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { type: "list" };
	if (tokens.length === 1) {
		const [token] = tokens;
		return WATCH_ACTIONS.has(token) ? { type: "watch" } : { type: "run", runId: token };
	}
	if (tokens.length === 2) {
		const [first, second] = tokens;
		if (WATCH_ACTIONS.has(first)) return { type: "watch", runId: second };
		if (WATCH_ACTIONS.has(second)) return { type: "watch", runId: first };
	}
	return { type: "run", runId: trimmed };
}

export function registerSubagentsCommand(
	pi: ExtensionAPI,
	registry: BackgroundRunRegistry,
	progress?: BackgroundProgressRuntime,
): void {
	pi.registerCommand(SUBAGENTS_COMMAND, {
		description:
			"List background subagent runs; <runId> shows status; watch|view|show [runId] or <runId> watch|view|show opens the live viewer",
		getArgumentCompletions: (argumentPrefix) =>
			completeSubagentsArgs(argumentPrefix, registry.list()),
		handler: async (args, ctx) => {
			const action = parseSubagentsArgs(args);
			if (action.type === "watch") {
				await handleWatchSubcommand(action.runId, ctx, registry, progress);
				return;
			}
			const activityOf = progress ? (runId: string) => progress.activityOf(runId) : undefined;
			if (action.type === "list") {
				const now = Date.now();
				const runs = registry.list();
				const activeCount = registry.activeRuns().length;
				const finishedCount = runs.length - activeCount;
				const lines = [
					runs.length === 0 ? "No background runs." : registry.formatStatus(now, activityOf),
					`Summary: ${activeCount} running, ${finishedCount} finished.`,
				];
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			const runId = action.runId;
			const run = registry.get(runId);
			if (!run) {
				ctx.ui.notify(
					`Unknown run id: ${runId}. Known ids: ${knownIdsText(registry)}. ${USAGE_HINT}`,
					"warning",
				);
				return;
			}
			const herdrHint = formatHerdrMirrorHint(run);
			const herdrSuffix = herdrHint ? ` | ${herdrHint}` : "";
			if (run.state === "running") {
				const activity = activityOf?.(run.id);
				const suffix = activity ? ` Activity: ${activity}` : "";
				ctx.ui.notify(`Run ${run.id} still running (${run.mode}).${suffix}${herdrSuffix}`, "info");
				return;
			}
			ctx.ui.notify(`${summarizeRun(run)}${herdrSuffix}`, "info");
		},
	});
}
