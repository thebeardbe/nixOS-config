/**
 * Running a subagent child and collecting its JSON-mode events into a
 * SingleResult. Presentation lives in render.ts.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentConfig } from "./agents.ts";
import {
	createAssistantTextEvent,
	createToolEndEvent,
	createToolStartEvent,
	type ProgressEvent,
} from "./background-progress.ts";
import { writeAppendedPrompt } from "./prompt.ts";
import { getFinalOutput, type SingleResult, type SubagentDetails } from "./results.ts";

export {
	getFinalOutput,
	getResultOutput,
	isFailedResult,
	truncateParallelOutput,
	type SingleResult,
	type SubagentDetails,
	type UsageStats,
} from "./results.ts";

/** Explicit extensions the parent session was started with, forwarded to each child. */
const EXTENSIONS_ENV = "PI_SUBAGENT_EXTENSIONS";

/** Ignored entries already reported, so a dispatch loop names each one once. */
const reportedExtensionEntries = new Set<string>();

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

export interface ForwardedExtensions {
	/** Child arguments, `--extension <path>` per usable entry, in the given order. */
	args: string[];
	/** One message per unusable entry, for the caller to surface. */
	warnings: string[];
}

/**
 * Child arguments for extensions the parent was started with, supplied via
 * PI_SUBAGENT_EXTENSIONS as absolute paths separated by the path delimiter.
 * Entries are validated: relative or missing paths are skipped with a warning,
 * and an unset variable is a no-op.
 */
export function forwardedExtensionArgs(raw: string | undefined): ForwardedExtensions {
	const args: string[] = [];
	const warnings: string[] = [];
	// Empty segments from doubled delimiters are skipped; real paths keep spaces.
	for (const entry of (raw ?? "").split(path.delimiter)) {
		if (!entry.trim()) continue;

		if (!path.isAbsolute(entry)) {
			warnings.push(
				`Ignoring ${EXTENSIONS_ENV} entry "${entry}": not an absolute path, so it would resolve differently in the subagent's working directory.`,
			);
			continue;
		}

		if (!fs.existsSync(entry)) {
			warnings.push(`Ignoring ${EXTENSIONS_ENV} entry "${entry}": no such file.`);
			continue;
		}

		args.push("--extension", entry);
	}
	return { args, warnings };
}

export type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;
export type OnProgressCallback = (event: ProgressEvent) => void;

export interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

export async function runSingleAgent(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	onWarning: ((message: string) => void) | undefined,
	onProgress?: OnProgressCallback,
): Promise<SingleResult> {
	const agent = agents.find((a) => a.name === agentName);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
	}

	// Skills and templates are dead weight for a fixed job; project rules arrive via prompt.ts.
	const args: string[] = ["--mode", "json", "-p", "--no-session", "--no-skills", "--no-prompt-templates", "--no-context-files"];
	const inheritsDispatchConfig = !agent.model;
	const model = agent.profileModel ?? agent.model ?? dispatchDefaults.model;
	if (model) args.push("--model", model);
	if (inheritsDispatchConfig && dispatchDefaults.thinkingLevel) {
		args.push("--thinking", dispatchDefaults.thinkingLevel);
	}
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

	// Parent guards must reach the child too; format lives in forwardedExtensionArgs.
	const forwardedExtensions = forwardedExtensionArgs(process.env[EXTENSIONS_ENV]);
	for (const warning of forwardedExtensions.warnings) {
		if (reportedExtensionEntries.has(warning)) continue;
		reportedExtensionEntries.add(warning);
		onWarning?.(warning);
	}
	args.push(...forwardedExtensions.args);

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
	};

	const emitUpdate = () => {
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	try {
		const appended = await writeAppendedPrompt(agent.name, agent.systemPrompt, cwd ?? defaultCwd);
		if (appended?.warning) onWarning?.(appended.warning);
		if (appended) {
			tmpPromptDir = appended.dir;
			tmpPromptPath = appended.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		args.push(`Task: ${task}`);
		let wasAborted = false;

		const exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: cwd ?? defaultCwd,
				shell: false,
				env: { ...process.env, PI_AGENT_ROLE: agent.name },
				stdio: ["ignore", "pipe", "pipe"],
			});
			let buffer = "";

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					currentResult.messages.push(msg);

					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						if (msg.stopReason) currentResult.stopReason = msg.stopReason;
						if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
						if (onProgress) {
							const progressEvent = createAssistantTextEvent(msg);
							if (progressEvent) onProgress(progressEvent);
						}
					}
					emitUpdate();
				}

				if (event.type === "tool_result_end" && event.message) {
					currentResult.messages.push(event.message as Message);
					emitUpdate();
				}

				if (!onProgress) return;
				if (event.type === "tool_execution_start") {
					onProgress(createToolStartEvent(String(event.toolName ?? "tool"), event.args));
				} else if (event.type === "tool_execution_end") {
					onProgress(
						createToolEndEvent({
							toolName: String(event.toolName ?? "tool"),
							isError: Boolean(event.isError),
							durationMs: typeof event.durationMs === "number" ? event.durationMs : undefined,
							result: event.result,
						}),
					);
				}
			};

			proc.stdout.on("data", (data) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stderr.on("data", (data) => {
				currentResult.stderr += data.toString();
			});

			proc.on("close", (code) => {
				if (buffer.trim()) processLine(buffer);
				resolve(code ?? 0);
			});

			proc.on("error", () => {
				resolve(1);
			});

			if (signal) {
				const killProc = () => {
					// An abort racing a natural exit must not discard output the child already produced.
					if (proc.exitCode !== null || proc.signalCode !== null) return;
					wasAborted = true;
					proc.kill("SIGTERM");
					setTimeout(() => {
						if (!proc.killed) proc.kill("SIGKILL");
					}, 5000);
				};
				if (signal.aborted) killProc();
				else signal.addEventListener("abort", killProc, { once: true });
			}
		});

		currentResult.exitCode = exitCode;
		if (wasAborted) throw new Error("Subagent was aborted");
		return currentResult;
	} finally {
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}
