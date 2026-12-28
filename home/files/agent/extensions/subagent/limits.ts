/**
 * Dispatch limits shared by the foreground and background subagent paths.
 *
 * Kept in one place so the two tool families cannot drift: the foreground
 * tool's validation and the background registry's active-run refusal must
 * agree on the same caps.
 */

/** Maximum number of tasks accepted by parallel dispatch. */
export const MAX_PARALLEL_TASKS = 8;

/** Maximum number of child processes run concurrently by parallel dispatch. */
export const MAX_CONCURRENCY = 4;

/** Maximum number of background runs allowed to be active at once. */
export const MAX_ACTIVE_BACKGROUND_RUNS = 8;
