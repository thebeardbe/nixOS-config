/**
 * Shared detection of shell commands that mutate files or repository state.
 *
 * Not an extension: pi only auto-discovers `extensions/*.ts` and
 * `extensions/--/index.ts`, so a file under `extensions/lib/` is inert and is
 * only loaded by the extensions that import it. Pure functions only: no pi
 * runtime imports, no side effects, and no process.env reads at module scope.
 */

// Verbs that create, remove, copy, move or change file metadata.
const FILE_VERBS = new Set(["rm", "rmdir", "cp", "mv", "mkdir", "touch", "tee", "chmod"]);
// `git` subcommands that change the index, working tree or repo state.
const GIT_VERBS = new Set([
  "add", "stage", "commit", "init", "rm", "mv", "push", "checkout", "reset",
  "clean", "apply", "rebase", "merge", "stash",
]);
// Package-manager subcommands that change installed packages (not `run`/`test`).
const PKG_VERBS = new Set(["i", "ci", "install", "add", "init", "create"]);
const PKG_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const SYSTEM_PKG_MANAGERS = new Set(["apt", "apt-get", "dnf", "yum", "apk", "brew", "pacman"]);
const SYSTEM_PKG_VERBS = new Set(["install", "remove", "upgrade", "update", "add", "del"]);
// Wrappers and shell keywords that run the real command that follows them.
const WRAPPERS = new Set([
  "sudo", "doas", "command", "env", "nohup", "time", "nice", "xargs",
  "if", "then", "elif", "else", "while", "until", "do", "!", "{",
]);

/** First real command word of a simple command, skipping `VAR=x` and wrappers. */
function firstVerb(part: string): { verb: string; rest: string[] } {
  const tokens = part.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (
    i < tokens.length &&
    (WRAPPERS.has(tokens[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))
  ) {
    i++;
  }
  return { verb: tokens[i] ?? "", rest: tokens.slice(i + 1) };
}

/** The git subcommand after any global options such as `-C <dir>`. */
function gitSubcommand(rest: string[]): string {
  let i = 0;
  while (i < rest.length) {
    const token = rest[i];
    if (!token.startsWith("-")) return token;
    if (
      token === "-C" || token === "-c" || token === "--git-dir" ||
      token === "--work-tree" || token === "--namespace"
    ) {
      i += 2;
      continue;
    }
    i++;
  }
  return "";
}

/** True when a redirect writes to a file other than /dev/null. */
function hasFileRedirect(command: string): boolean {
  for (const match of command.matchAll(/>>?/g)) {
    const at = match.index ?? 0;
    const previous = at > 0 ? command[at - 1] : "";
    if (previous === "<" || previous === "\\" || previous === "-" || previous === "=") continue;
    const after = command.slice(at + match[0].length).replace(/^\|/, "");
    if (/^\s*(?:&|\(|=)/.test(after)) continue;
    const target = after.match(/^\s*(?:"([^"]*)"|'([^']*)'|([^\s;&|<>()]+))/);
    if (!target) continue;
    const path = target[1] ?? target[2] ?? target[3] ?? "";
    if (path === "/dev/null") continue;
    return true;
  }
  return false;
}

function isInPlaceFlag(token: string): boolean {
  return token === "--in-place" || token.startsWith("--in-place=") || /^-[A-Za-z]*i/.test(token);
}

/** True when the shell command would change files or repo state. */
export function isMutatingBash(command: string): boolean {
  const cmd = String(command ?? "");
  if (!cmd.trim()) return false;

  const withoutComparisons = cmd
    .replace(/\[\[[\s\S]*?\]\]/g, " ")
    .replace(/\(\([\s\S]*?\)\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ");
  if (hasFileRedirect(withoutComparisons)) return true;

  for (const part of cmd.split(/[;&|\n]+/)) {
    const { verb, rest } = firstVerb(part);
    if (!verb) continue;
    const sub = verb === "git" ? gitSubcommand(rest) : (rest[0] ?? "");
    if (FILE_VERBS.has(verb)) return true;
    if (verb === "sed" && rest.some(isInPlaceFlag)) return true;
    if (verb === "curl" || verb === "wget") return true;
    if (verb === "git" && GIT_VERBS.has(sub)) return true;
    if (PKG_MANAGERS.has(verb) && PKG_VERBS.has(sub)) return true;
    if (SYSTEM_PKG_MANAGERS.has(verb) && SYSTEM_PKG_VERBS.has(sub)) return true;
    if ((verb === "pip" || /^pip[0-9.]+$/.test(verb)) && sub === "install") return true;
    if (verb === "poetry" && sub === "add") return true;
    if (verb === "cargo" && (sub === "new" || sub === "add")) return true;
    if (verb === "go" && sub === "mod" && rest[1] === "init") return true;
    if (verb === "npx" && (sub === "create" || sub.startsWith("create-"))) return true;
  }
  return false;
}
