/**
 * Optional herdr-core mirror launcher for background runs. Detects a running
 * `hc` core, then launches one read-only mirror terminal per run. Missing hc
 * or a stopped core is silent; a real launch failure warns once.
 */

import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { truncateProgressText } from "./background-progress.ts";

export const HERDR_ENV_VAR = "SUBAGENTS_HERDR";
export const MIRROR_SCRIPT_PATH = fileURLToPath(new URL("./mirror.ts", import.meta.url));

const HERDR_STATUS_TIMEOUT_MS = 2_000;
const HERDR_LAUNCH_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_ERROR_DETAIL_CHARS = 240;
const MAX_HC_NAME_LENGTH = 32;
const HC_NAME_PREFIX = "sub";
const HC_NAME_INVALID = /[^a-z0-9_-]+/g;
const HC_NAME_TRIM = /^-+|-+$/g;
const OFF_VALUES = new Set(["off", "0", "false"]);
const LIVE_CORE_STATES = new Set(["live", "running"]);

export interface HerdrExecResult {
	stdout: string;
	stderr: string;
	exitCode?: number;
}

export interface HerdrExecOptions {
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
}

export type HerdrExecRunner = (
	command: string,
	args: readonly string[],
	options: HerdrExecOptions,
) => Promise<HerdrExecResult>;

export interface HerdrDetectionOptions {
	env?: NodeJS.ProcessEnv;
	runner?: HerdrExecRunner;
	timeoutMs?: number;
}

export interface HerdrMirrorTarget {
	runId: string;
	firstAgent: string;
	cwd: string;
}

export interface HerdrMirrorLaunchRequest {
	target: HerdrMirrorTarget;
	warn: (message: string) => void;
	onAddress: (address: string) => void;
}

export interface HerdrMirrorController {
	launch(request: HerdrMirrorLaunchRequest): void;
	resetSession(): void;
}

export interface CreateHerdrMirrorOptions {
	env?: NodeJS.ProcessEnv;
	runner?: HerdrExecRunner;
	nodePath?: string;
	mirrorScriptPath?: string;
	statusTimeoutMs?: number;
	launchTimeoutMs?: number;
	instanceId?: string;
}

export interface HerdrMirrorArgsInput {
	instanceId: string;
	runId: string;
	firstAgent: string;
	cwd: string;
	nodePath?: string;
	mirrorScriptPath?: string;
}

export interface HerdrRunOutput {
	address: string;
	parent?: string;
}

function defaultRunner(
	command: string,
	args: readonly string[],
	options: HerdrExecOptions,
): Promise<HerdrExecResult> {
	return new Promise((resolve, reject) => {
		execFile(
			command,
			[...args],
			{ env: options.env, timeout: options.timeoutMs, maxBuffer: MAX_OUTPUT_BYTES },
			(error, stdout, stderr) => {
				if (error) {
					const detail = truncateProgressText(String(stderr), MAX_ERROR_DETAIL_CHARS);
					const message = detail ? `${error.message}: ${detail}` : error.message;
					reject(new Error(message));
					return;
				}
				resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 });
			},
		);
	});
}

function sanitizeNamePart(value: string, fallback: string): string {
	const clean = value.toLowerCase().replace(HC_NAME_INVALID, "-").replace(HC_NAME_TRIM, "");
	return clean || fallback;
}

export function isHerdrEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = (env[HERDR_ENV_VAR] ?? "").trim().toLowerCase();
	return !OFF_VALUES.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLiveState(value: unknown): boolean {
	return typeof value === "string" && LIVE_CORE_STATES.has(value.trim().toLowerCase());
}

export function parseHerdrServerStatus(stdout: string): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		return false;
	}
	if (!isRecord(parsed) || !isRecord(parsed.core)) return false;
	const core = parsed.core;
	if (typeof core.id !== "string" || core.id.trim() === "") return false;
	const pid = core.pid !== undefined ? core.pid : parsed.pid;
	if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) return false;
	if (core.state !== undefined && !isLiveState(core.state)) return false;
	if (parsed.state !== undefined && !isLiveState(parsed.state)) return false;
	return true;
}

export function parseHerdrRunOutput(stdout: string): HerdrRunOutput | undefined {
	const trimmed = stdout.trim();
	if (!trimmed) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const record = parsed as { address?: unknown; parent?: unknown };
	if (typeof record.address !== "string" || record.address.trim() === "") return undefined;
	const parent =
		typeof record.parent === "string" && record.parent.trim() !== ""
			? record.parent.trim()
			: undefined;
	return { address: record.address.trim(), ...(parent ? { parent } : {}) };
}

export function buildHerdrMirrorName(instanceId: string, runId: string, firstAgent: string): string {
	const instance = sanitizeNamePart(instanceId, "inst");
	const run = sanitizeNamePart(runId, "run");
	const agent = sanitizeNamePart(firstAgent, "agent");
	const base = `${HC_NAME_PREFIX}-${instance}-${run}`;
	if (base.length <= MAX_HC_NAME_LENGTH) {
		const available = MAX_HC_NAME_LENGTH - base.length - 1;
		return available >= 1 ? `${base}-${agent.slice(0, available)}` : base;
	}
	const prefix = `${HC_NAME_PREFIX}-`;
	const runSuffix = `-${run}`;
	const instanceBudget = MAX_HC_NAME_LENGTH - prefix.length - runSuffix.length;
	if (instanceBudget >= 1) return `${prefix}${instance.slice(0, instanceBudget)}${runSuffix}`;
	const nameWithRun = `${prefix}${run}`;
	if (nameWithRun.length <= MAX_HC_NAME_LENGTH) return nameWithRun;
	return `${prefix}${run.slice(0, MAX_HC_NAME_LENGTH - prefix.length)}`;
}

export function buildHerdrMirrorArgs(input: HerdrMirrorArgsInput): string[] {
	return [
		"run",
		"--bg",
		"--json",
		"--rm",
		"--name",
		buildHerdrMirrorName(input.instanceId, input.runId, input.firstAgent),
		"--cwd",
		input.cwd,
		input.nodePath ?? process.execPath,
		"--experimental-strip-types",
		input.mirrorScriptPath ?? MIRROR_SCRIPT_PATH,
		input.instanceId,
		input.runId,
	];
}

export async function detectHerdrRunning(options: HerdrDetectionOptions = {}): Promise<boolean> {
	const env = options.env ?? process.env;
	try {
		const result = await (options.runner ?? defaultRunner)("hc", ["server", "status", "--json"], {
			env,
			timeoutMs: options.timeoutMs ?? HERDR_STATUS_TIMEOUT_MS,
		});
		if (result.exitCode !== undefined && result.exitCode !== 0) return false;
		return parseHerdrServerStatus(result.stdout);
	} catch {
		return false;
	}
}

export function createHerdrMirror(options: CreateHerdrMirrorOptions = {}): HerdrMirrorController {
	const env = options.env ?? process.env;
	const runner = options.runner ?? defaultRunner;
	if (!options.instanceId) {
		throw new Error('createHerdrMirror requires the "instanceId" option');
	}
	const instanceId = options.instanceId;
	const statusTimeoutMs = options.statusTimeoutMs ?? HERDR_STATUS_TIMEOUT_MS;
	const launchTimeoutMs = options.launchTimeoutMs ?? HERDR_LAUNCH_TIMEOUT_MS;
	const nodePath = options.nodePath ?? process.execPath;
	const mirrorScriptPath = options.mirrorScriptPath ?? MIRROR_SCRIPT_PATH;
	let confirmedRunning = false;
	let detection: Promise<boolean> | undefined;

	const ensureRunning = async (): Promise<boolean> => {
		if (confirmedRunning) return true;
		if (!detection) {
			detection = detectHerdrRunning({ env, runner, timeoutMs: statusTimeoutMs })
				.then((running) => {
					if (running) confirmedRunning = true;
					return running;
				})
				.finally(() => {
					detection = undefined;
				});
		}
		return detection;
	};

	const launch = (request: HerdrMirrorLaunchRequest): void => {
		if (!isHerdrEnabled(env)) return;
		const { target, warn, onAddress } = request;
		void (async () => {
			if (!(await ensureRunning())) return;
			const args = buildHerdrMirrorArgs({
				instanceId,
				runId: target.runId,
				firstAgent: target.firstAgent,
				cwd: target.cwd,
				nodePath,
				mirrorScriptPath,
			});
			try {
				const result = await runner("hc", args, { env, timeoutMs: launchTimeoutMs });
				const parsed = parseHerdrRunOutput(result.stdout);
				if (!parsed) {
					confirmedRunning = false;
					warn(
						`Background run ${target.runId}: herdr mirror launch failed (hc returned unexpected output); continuing without a mirror.`,
					);
					return;
				}
				onAddress(parsed.address);
			} catch (error) {
				confirmedRunning = false;
				const message = error instanceof Error ? error.message : String(error);
				warn(
					`Background run ${target.runId}: herdr mirror launch failed (${truncateProgressText(message, MAX_ERROR_DETAIL_CHARS)}); continuing without a mirror.`,
				);
			}
		})();
	};

	return {
		launch,
		resetSession: () => {
			confirmedRunning = false;
			detection = undefined;
		},
	};
}
