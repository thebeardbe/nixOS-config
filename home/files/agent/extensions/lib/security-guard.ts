/**
 * Shared read-only decision logic for the security-reviewer role.
 *
 * The policy is an allow-list that defaults to deny: only read, grep, find and
 * ls are permitted, and every other tool name is blocked, known or unknown.
 *
 * Not an extension: pi only auto-discovers `extensions/*.ts` and
 * `extensions/--/index.ts`, so a file under `extensions/lib/` is inert and is
 * only loaded by the extensions that import it. Pure functions only: no pi
 * runtime imports, no side effects, and no process.env reads at module scope.
 */

const SECURITY_ALLOWED_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);

/**
 * Returns a reason when a tool call is blocked for security-reviewer, else null.
 * Only the allow-listed read-only tools pass; every other tool is denied.
 */
export function securityToolCallBlockReason(toolName: string, input: unknown): string | null {
  if (SECURITY_ALLOWED_TOOLS.has(toolName)) return null;

  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const path = typeof args.path === "string" && args.path.trim() !== "" ? args.path : null;
  const target = path === null ? "" : ` at "${path}"`;

  if (toolName === "bash") {
    return `tool "bash"${target} is not allowed for security-reviewer: the agent has no shell.`;
  }

  return `tool "${toolName}"${target} is not allowed for security-reviewer: it is read-only and has no write access.`;
}
