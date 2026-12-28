/**
 * Dispatch helpers shared by the foreground and background subagent tools:
 * bounded concurrency and the project-local agent confirmation gate.
 */

import type { AgentConfig, AgentScope } from "./agents.ts";

export async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

export interface ProjectConfirmationContext {
	hasUI: boolean;
	isProjectTrusted(): boolean;
	ui: { confirm(title: string, message: string): Promise<boolean> };
}

export interface ProjectConfirmationOptions {
	requestedAgentNames: Iterable<string>;
	agents: AgentConfig[];
	projectAgentsDir: string | null;
	agentScope: AgentScope;
	confirmProjectAgents: boolean;
	ctx: ProjectConfirmationContext;
}

/**
 * Ask for approval before running any project-local agent in an untrusted
 * project. Returns true when the dispatch may proceed.
 */
export async function confirmProjectLocalAgents(options: ProjectConfirmationOptions): Promise<boolean> {
	const { requestedAgentNames, agents, projectAgentsDir, agentScope, ctx } = options;
	if (
		!(
			(agentScope === "project" || agentScope === "both") &&
			options.confirmProjectAgents &&
			ctx.hasUI &&
			!ctx.isProjectTrusted()
		)
	) {
		return true;
	}

	const projectAgentsRequested = Array.from(requestedAgentNames)
		.map((name) => agents.find((a) => a.name === name))
		.filter((a): a is AgentConfig => a?.source === "project");

	if (projectAgentsRequested.length === 0) return true;

	const names = projectAgentsRequested.map((a) => a.name).join(", ");
	const dir = projectAgentsDir ?? "(unknown)";
	return ctx.ui.confirm(
		"Run project-local agents?",
		`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
	);
}
