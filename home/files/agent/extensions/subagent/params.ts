/**
 * Tool parameters for the subagent tool.
 *
 * Kept in its own module because both the tool definition (index.ts) and the
 * renderers (render.ts) need the same shape: the renderers are typed from the
 * schema, so the drawn call cannot drift from the accepted arguments.
 */

import type { Static } from "typebox";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

export const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

export type SubagentArgs = Static<typeof SubagentParams>;

export const SubagentStartParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(
		Type.Array(TaskItem, { description: "Array of {agent, task} for parallel background execution" }),
	),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

export type SubagentStartArgs = Static<typeof SubagentStartParams>;

export const SubagentStatusParams = Type.Object({
	runId: Type.Optional(Type.String({ description: "Background run id to inspect (for example bg-1)" })),
});

export type SubagentStatusArgs = Static<typeof SubagentStatusParams>;

export const SubagentWaitParams = Type.Object({
	runId: Type.Optional(
		Type.String({ description: "Background run id to wait for. Omit to wait for every active run." }),
	),
	timeoutMs: Type.Optional(
		Type.Number({ description: "Maximum wait in milliseconds (default 300000, range 1000..600000)" }),
	),
});

export type SubagentWaitArgs = Static<typeof SubagentWaitParams>;

export const SubagentCancelParams = Type.Object({
	runId: Type.String({ description: "Background run id to cancel" }),
});

export type SubagentCancelArgs = Static<typeof SubagentCancelParams>;
