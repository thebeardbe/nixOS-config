/**
 * Progress log location, id validation, and stale log cleanup under
 * /tmp/pi-subagents/<instanceId>-<runId>.jsonl.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export const PROGRESS_LOG_DIR = "/tmp/pi-subagents";
export const PROGRESS_LOG_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
export const PROGRESS_LOG_EXTENSION = ".jsonl";
const PROGRESS_LOG_RETENTION_MS = 24 * 60 * 60 * 1000;

export function progressLogPath(instanceId: string, runId: string): string {
	if (typeof instanceId !== "string" || !PROGRESS_LOG_ID_PATTERN.test(instanceId)) {
		throw new Error("Invalid instanceId: expected [A-Za-z0-9_-]+");
	}
	if (typeof runId !== "string" || !PROGRESS_LOG_ID_PATTERN.test(runId)) {
		throw new Error("Invalid runId: expected [A-Za-z0-9_-]+");
	}
	return path.join(PROGRESS_LOG_DIR, `${instanceId}-${runId}${PROGRESS_LOG_EXTENSION}`);
}

export function cleanupOldProgressLogs(now = Date.now()): void {
	let names: string[];
	try {
		names = fs.readdirSync(PROGRESS_LOG_DIR);
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.endsWith(PROGRESS_LOG_EXTENSION)) continue;
		const filePath = path.join(PROGRESS_LOG_DIR, name);
		try {
			const stat = fs.statSync(filePath);
			if (now - stat.mtimeMs > PROGRESS_LOG_RETENTION_MS) fs.unlinkSync(filePath);
		} catch {
			// Cleanup is best effort by contract; a missing or locked old log is skipped.
		}
	}
}
