/**
 * Quote-aware word splitting and Nix test-command wrapper parsing for the
 * reviewer test-command validator. Pure functions only: no fs, no env, no side
 * effects.
 */

export type NixWrapperParseResult = { inner: string } | { detail: string };
export type NixWrapperRunner = "nix" | "nix-shell";

const SAFE_TOKEN = /^[A-Za-z0-9._+#:@/=-]+$/;

export function splitCommandWords(command: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        word += command[++i]!;
        started = true;
        continue;
      }
      word += ch;
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= command.length) return null;
      word += command[++i]!;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        words.push(word);
        word = "";
        started = false;
      }
      continue;
    }
    word += ch;
    started = true;
  }

  if (quote !== null) return null;
  if (started) words.push(word);
  return words;
}

function safeTokenProblem(token: string, label: string): string | null {
  if (token === "" || /\s/.test(token)) return `the ${label} "${token}" must not contain whitespace`;
  if (token.startsWith("-")) return `the ${label} "${token}" must not start with "-"`;
  if (token.includes("..")) return `the ${label} "${token}" must not contain ".."`;
  if (!SAFE_TOKEN.test(token)) return `the ${label} "${token}" is not a safe token`;
  return null;
}

function quoteWord(word: string): string {
  if (word !== "" && SAFE_TOKEN.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

function reconstructInner(words: string[]): string {
  if (words.length === 1) return words[0]!;
  return words.map(quoteWord).join(" ");
}

function parseNix(args: string[]): NixWrapperParseResult {
  const sub = args[0];
  if (sub !== "develop" && sub !== "shell") {
    return { detail: 'only "nix develop" and "nix shell" are allowed' };
  }
  const rest = args.slice(1);
  const commandIndex = rest.findIndex((token) => token === "--command" || token === "-c");
  if (commandIndex === -1) {
    return { detail: 'nix develop/shell requires "--command" or "-c" with an inner test command' };
  }
  const refs = rest.slice(0, commandIndex);
  for (const ref of refs) {
    if (ref.startsWith("-")) {
      return { detail: `the nix option "${ref}" is not allowed before "--command"/"-c"` };
    }
    const problem = safeTokenProblem(ref, "flake reference");
    if (problem !== null) return { detail: problem };
  }
  if (sub === "develop" && refs.length > 1) {
    return { detail: "nix develop accepts at most one flake reference" };
  }
  if (sub === "shell" && refs.length === 0) {
    return { detail: "nix shell requires at least one flake or installable reference" };
  }
  const innerWords = rest.slice(commandIndex + 1);
  if (innerWords.length === 0) {
    return { detail: '"--command"/"-c" requires an inner test command' };
  }
  return { inner: reconstructInner(innerWords) };
}

function parseNixShell(args: string[]): NixWrapperParseResult {
  let index = 0;
  while (index < args.length) {
    const token = args[index]!;
    if (token === "--run" || token === "--command") {
      const innerWords = args.slice(index + 1);
      if (innerWords.length === 0) {
        return { detail: `"${token}" requires an inner test command` };
      }
      return { inner: reconstructInner(innerWords) };
    }
    if (token === "--pure") {
      index++;
      continue;
    }
    if (token === "-p" || token === "--packages") {
      index++;
      let count = 0;
      while (index < args.length && !args[index]!.startsWith("-")) {
        const problem = safeTokenProblem(args[index]!, "package name");
        if (problem !== null) return { detail: problem };
        count++;
        index++;
      }
      if (count === 0) {
        return { detail: `"${token}" requires one or more package names` };
      }
      continue;
    }
    if (token === "-A" || token === "--attr") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { detail: `"${token}" requires a safe attribute name` };
      }
      const problem = safeTokenProblem(value, "attribute name");
      if (problem !== null) return { detail: problem };
      index += 2;
      continue;
    }
    return { detail: `the nix-shell option or argument "${token}" is not allowed` };
  }
  return { detail: 'nix-shell requires "--run" or "--command" with an inner test command' };
}

export function parseNixTestWrapper(runner: NixWrapperRunner, args: string[]): NixWrapperParseResult {
  return runner === "nix" ? parseNix(args) : parseNixShell(args);
}
