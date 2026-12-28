/**
 * Summary text builders shared by the foreground tool and background runs.
 *
 * The wording is part of the subagent contract, so the two paths call the same
 * functions rather than keeping parallel copies that can drift.
 */

import { getFinalOutput, getResultOutput, isFailedResult, truncateParallelOutput, type SingleResult } from "./results.ts";

export interface SingleSummary {
	text: string;
	isError: boolean;
}

export function buildSingleSummary(result: SingleResult): SingleSummary {
	if (isFailedResult(result)) {
		const errorMsg = getResultOutput(result);
		return { text: `Agent ${result.stopReason || "failed"}: ${errorMsg}`, isError: true };
	}
	return { text: getFinalOutput(result.messages) || "(no output)", isError: false };
}

export function buildParallelSummary(results: SingleResult[]): string {
	const successCount = results.filter((r) => !isFailedResult(r)).length;
	const summaries = results.map((r) => {
		const output = truncateParallelOutput(getResultOutput(r));
		const status = isFailedResult(r)
			? `failed${r.stopReason && r.stopReason !== "end" ? ` (${r.stopReason})` : ""}`
			: "completed";
		return `### [${r.agent}] ${status}\n\n${output}`;
	});
	return `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`;
}
