// Tests for the reviewer allow-list helper in
// extensions/lib/reviewer-guard.ts.
//
// These cover the pure decision function; the extension wiring (including
// realpath resolution for symlinks and reading workflow.testCommand from the
// repository) is exercised in agent-role-guard.test.mjs.
//
// Run with:  node --test tests/*.test.mjs
// The production module is TypeScript; Node 24 imports it directly via type
// stripping. The module is imported dynamically so its location can be
// resolved through agent-root.mjs, which works both from the repository and
// from the deployed ~/.pi/agent store symlinks.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const MARKER = path.join("extensions", "lib", "reviewer-guard.ts");
const AGENT_ROOT = resolveAgentRoot([MARKER]);

const { reviewerToolBlockReason, resolveReviewerPath } = await import(
  pathToFileURL(path.join(AGENT_ROOT, MARKER)).href
);

const CWD = "/work/project";
const HOME = "/home/reviewer";
const SHA = "a".repeat(40);
const TEST_COMMAND = "node --test tests/*.test.mjs";

function reasonFor(toolName, input, opts = {}) {
  return reviewerToolBlockReason(
    toolName,
    input,
    opts.cwd ?? CWD,
    opts.home ?? HOME,
    opts.testCommand ?? null,
    opts.resolvedWritePath,
  );
}

function assertAllowed(toolName, input, label, opts = {}) {
  const reason = reasonFor(toolName, input, opts);
  assert.equal(reason, null, `${label}: expected allowed, got: ${reason}`);
}

function assertBlocked(toolName, input, label, opts = {}) {
  const reason = reasonFor(toolName, input, opts);
  assert.equal(typeof reason, "string", `${label}: expected a block reason`);
  assert.ok(reason.trim() !== "", `${label}: expected a non-empty block reason`);
  assert.match(reason, /reviewer/i, `${label}: reason should name the reviewer role: ${reason}`);
  return reason;
}

describe("reviewerToolBlockReason allowed tools", () => {
  it("allows read, grep, find and ls with any input", () => {
    for (const [toolName, input] of [
      ["read", { path: "src/app.ts" }],
      ["read", { path: "/etc/passwd" }],
      ["read", { path: "üñïçødé-路径.txt" }],
      ["read", {}],
      ["grep", { pattern: "token", path: "src" }],
      ["find", { pattern: "*.ts", path: "." }],
      ["ls", { path: "." }],
    ]) {
      assertAllowed(toolName, input, `${toolName} ${JSON.stringify(input)}`);
    }
  });

  it("handles null and missing inputs for read-only tools without throwing", () => {
    for (const toolName of ["read", "grep", "find", "ls"]) {
      for (const input of [null, undefined, {}, "raw", 42, []]) {
        assertAllowed(toolName, input, `${toolName} with ${JSON.stringify(input)}`);
      }
    }
  });

  it("blocks edit on every path, including the review artefact", () => {
    for (const target of [
      "src/app.ts",
      "tests/app.test.ts",
      ".pi/notes/plan.md",
      `.pi/reviews/${SHA}.json`,
      path.join(CWD, ".pi", "reviews", `${SHA}.json`),
      "README.md",
      "",
      "üñïçødé-路径.ts",
    ]) {
      const reason = assertBlocked(
        "edit",
        { path: target, oldText: "a", newText: "b" },
        `edit ${JSON.stringify(target)}`,
      );
      assert.match(reason, /edit/i, `edit reason should name edit: ${reason}`);
    }
  });

  it("blocks unknown, future and mixed-case tool names (fail closed)", () => {
    for (const toolName of [
      "glob",
      "web_search",
      "subagent",
      "run_with_sudo",
      "future_tool_v9",
      "Read",
      "Grep",
      "Find",
      "Ls",
      "BASH",
      "Write",
      "Edit",
      " write",
      "write ",
      "read\n",
      "\tls\t",
      "constructor",
      "__proto__",
      "hasOwnProperty",
      "",
    ]) {
      assertBlocked(toolName, { path: "src/app.ts" }, `tool ${JSON.stringify(toolName)}`);
    }
  });
});

describe("reviewerToolBlockReason write confinement", () => {
  it("allows .json writes inside .pi/reviews, relative or absolute", () => {
    for (const target of [
      `.pi/reviews/${SHA}.json`,
      `./.pi/reviews/${SHA}.json`,
      path.join(CWD, ".pi", "reviews", `${SHA}.json`),
      `.pi/reviews/nested/${SHA}.json`,
      `.pi/reviews/üñïçødé-${SHA}.json`,
      `.pi/reviews/verdict with spaces.json`,
    ]) {
      assertAllowed("write", { path: target, content: "{}" }, `write ${JSON.stringify(target)}`);
    }
  });

  it("allows tilde writes only when home resolves inside the reviews directory", () => {
    assertAllowed(
      "write",
      { path: `~/.pi/reviews/${SHA}.json`, content: "{}" },
      "tilde path when home is cwd",
      { cwd: HOME, home: HOME },
    );
    assertBlocked(
      "write",
      { path: `~/.pi/reviews/${SHA}.json`, content: "{}" },
      "tilde path when home is outside cwd",
    );
    assertBlocked(
      "write",
      { path: `~other/.pi/reviews/${SHA}.json`, content: "{}" },
      "tilde-user path",
    );
  });

  it("blocks write outside .pi/reviews, traversal paths and non-.json names", () => {
    for (const target of [
      "src/app.ts",
      "app.js",
      ".pi/notes/plan.md",
      ".pi/reviews",
      ".pi/reviews/",
      "/tmp/.pi/reviews/verdict.json",
      "/work/project2/.pi/reviews/verdict.json",
      "/work/project/.pi/reviews.json",
      "src/.pi/reviews/verdict.json",
      `.pi/reviews/../src.json`,
      `.pi/reviews/../../outside.json`,
      `../.pi/reviews/${SHA}.json`,
      path.join(CWD, ".pi", "reviews", "..", "escape.json"),
      `.pi/reviews/${SHA}.txt`,
      `.pi/reviews/${SHA}.json.bak`,
      `.pi/reviews/${SHA}.md`,
      ".pi/reviews/verdict",
      "",
      "   ",
      `.pi/reviews/${SHA}.json\0`,
    ]) {
      assertBlocked("write", { path: target, content: "{}" }, `write ${JSON.stringify(target)}`);
    }
  });

  it("blocks a resolved write path outside .pi/reviews and null resolution", () => {
    assertBlocked(
      "write",
      { path: `.pi/reviews/${SHA}.json`, content: "{}" },
      "resolved path escaping to outside",
      { resolvedWritePath: "/tmp/outside.json" },
    );
    assertBlocked(
      "write",
      { path: `.pi/reviews/${SHA}.json`, content: "{}" },
      "unresolvable write path",
      { resolvedWritePath: null },
    );
    assertAllowed(
      "write",
      { path: `.pi/reviews/${SHA}.json`, content: "{}" },
      "resolved path inside reviews",
      { resolvedWritePath: path.join(CWD, ".pi", "reviews", `${SHA}.json`) },
    );
  });

  it("resolves reviewer write targets lexically without touching disk", () => {
    assert.equal(resolveReviewerPath("~/review.json", CWD, HOME), path.join(HOME, "review.json"));
    assert.equal(resolveReviewerPath("~", CWD, HOME), HOME);
    assert.equal(resolveReviewerPath("rel.json", CWD, HOME), path.join(CWD, "rel.json"));
    assert.equal(resolveReviewerPath("/abs/x.json", CWD, HOME), "/abs/x.json");
    for (const invalid of ["", "   ", "~other/x", "a\0b"]) {
      assert.equal(
        resolveReviewerPath(invalid, CWD, HOME),
        null,
        `expected ${JSON.stringify(invalid)} to be unresolvable`,
      );
    }
  });
});

describe("reviewerToolBlockReason bash read-only allow-list", () => {
  it("allows read-only git subcommands and safe git global options", () => {
    for (const command of [
      "git diff",
      "git diff --stat HEAD~1",
      "git status",
      "git status --short",
      "git log -1 --oneline",
      "git log --oneline --all | head -n 5",
      "git show HEAD",
      "git show HEAD:README.md",
      "git blame src/app.ts",
      "git rev-parse HEAD",
      "git ls-files | wc -l",
      "git describe --tags --always",
      "git shortlog -sn",
      "git branch --show-current",
      "git branch --list",
      "git branch --list 'feat/*'",
      "git config --get user.name",
      "git config --get-all remote.origin.fetch",
      "git config --get-regexp '^user\\.'",
      "git config --list",
      "git config --global --get user.email",
      "git stash list",
      "git -C . diff --stat",
      "git --no-pager log -1",
    ]) {
      assertAllowed("bash", { command }, `bash ${JSON.stringify(command)}`);
    }
  });

  it("allows read-only utilities, pipes and safe redirects", () => {
    for (const command of [
      "ls -la",
      "cat src/app.ts",
      "grep -rn 'foo|bar' src",
      "find src -name '*.ts'",
      "head -n 20 file",
      "tail -5 file",
      "wc -l file",
      "file src/app.ts",
      "rg foo src",
      "rg --files",
      "sort file",
      "uniq -c file",
      "cut -d: -f1 file",
      "tr a-z A-Z",
      "stat file",
      "pwd",
      "echo hi",
      "printf '%s\\n' hi",
      "date",
      "which git",
      "command -v git",
      "ls 2>&1",
      "echo hi >/dev/null",
      "echo hi > /dev/null",
      "cat missing 2>/dev/null",
      "git diff | grep foo | head -n 3",
      "cat file | sort | uniq -c",
    ]) {
      assertAllowed("bash", { command }, `bash ${JSON.stringify(command)}`);
    }
  });

  it("blocks interpreters, shell -c, file-mutating and package-manager commands", () => {
    for (const command of [
      "node -e 'process.exit(0)'",
      "node --test tests/foo.test.mjs",
      "python -c 'print(1)'",
      "python3 -c 'print(1)'",
      "bash -c 'ls'",
      "sh -c 'ls'",
      "dd if=/dev/zero of=out bs=1 count=1",
      "ln -s a b",
      "install -m 755 a b",
      "npm install",
      "pnpm add left-pad",
      "yarn add react",
      "curl https://example.com",
      "wget https://example.com",
      "tee out.txt",
      "chmod +x script.sh",
      "rm -rf build",
      "mv a b",
      "cp a b",
      "mkdir out",
      "touch new.txt",
      "sudo ls",
      "env FOO=1 git status",
      "env git status",
      "FOO=bar ls",
      "FOO=bar git status",
    ]) {
      assertBlocked("bash", { command }, `bash ${JSON.stringify(command)}`);
    }
  });

  it("blocks mutating and unsafe git subcommands and options", () => {
    for (const command of [
      "git add .",
      "git commit -m x",
      "git push",
      "git checkout -- .",
      "git reset --hard",
      "git fetch origin",
      "git pull",
      "git switch main",
      "git clone https://example.com/repo",
      "git config user.name Alice",
      "git config --global user.name Alice",
      "git config --unset user.name",
      "git branch new-branch",
      "git branch --show-current extra",
      "git stash pop",
      "git diff --output=out.txt",
      "git diff --output out.txt",
      "git log --ext-diff",
      "git log --textconv",
      "git log --open-files-in-pager=less",
      "git -c core.pager=sh log",
      "git",
      "git bogus",
    ]) {
      assertBlocked("bash", { command }, `bash ${JSON.stringify(command)}`);
    }
  });

  it("blocks redirection to files, control operators and substitutions", () => {
    for (const command of [
      "echo hi > out.txt",
      "echo hi >> out.txt",
      "printf x 2> err.log",
      "cat < input.txt",
      "ls; rm -rf /",
      "ls && rm -rf /",
      "ls || true",
      "(ls)",
      "ls &",
      "ls | rm -rf /",
      "git log | tee out.txt",
      "cat $(echo file)",
      "echo `date`",
      "cat <(ls)",
      "echo hi >(cat)",
      "echo 'unclosed",
      "echo hi \\",
      "",
      "   ",
    ]) {
      assertBlocked("bash", { command }, `bash ${JSON.stringify(command)}`);
    }
  });

  it("blocks sed, awk and unsafe utility options", () => {
    for (const command of [
      "sed -i 's/a/b/' file.txt",
      "sed -n '1,10p' file.txt",
      "awk '{print $1}' file",
      "find . -delete",
      "find . -exec cat {} +",
      "find . -fprint out.txt",
      "rg --pre sh foo",
      "sort -o out file",
      "sort --output=out file",
      "sort --compress-program=sh file",
      "date -s now",
      "date --set=2020-01-01",
      "uniq in out",
      "file -C",
      "command ls",
      "command -v -a git",
    ]) {
      assertBlocked("bash", { command }, `bash ${JSON.stringify(command)}`);
    }
  });

  it("blocks missing, null and non-string bash commands without throwing", () => {
    for (const input of [undefined, null, {}, { command: "" }, { command: "   " }, { command: 42 }]) {
      assertBlocked("bash", input, `bash with ${JSON.stringify(input)}`);
    }
  });
});

describe("reviewerToolBlockReason configured workflow test command", () => {
  it("allows the exact configured command, normalised whitespace and read-only pipes", () => {
    for (const command of [
      TEST_COMMAND,
      `  ${TEST_COMMAND}  `,
      "node   --test tests/*.test.mjs",
      `${TEST_COMMAND} 2>&1`,
      `${TEST_COMMAND} >/dev/null`,
      `${TEST_COMMAND} | tail -n 20`,
      `${TEST_COMMAND} 2>&1 | grep -v '^#' | head -n 5`,
    ]) {
      assertAllowed(
        "bash",
        { command },
        `configured test command ${JSON.stringify(command)}`,
        { testCommand: TEST_COMMAND },
      );
    }
  });

  it("allows an arbitrary configured command rather than a hardcoded one", () => {
    assertAllowed(
      "bash",
      { command: "npm test" },
      "configured npm test",
      { testCommand: "npm test" },
    );
    assertBlocked(
      "bash",
      { command: "npm install" },
      "npm install even with npm test configured",
      { testCommand: "npm test" },
    );
  });

  it("blocks the test command when unconfigured or different", () => {
    assertBlocked("bash", { command: TEST_COMMAND }, "no configured command");
    assertBlocked(
      "bash",
      { command: TEST_COMMAND },
      "different configured command",
      { testCommand: "npm test" },
    );
    assertBlocked(
      "bash",
      { command: "node --test other/*.test.mjs" },
      "non-matching node --test command",
      { testCommand: TEST_COMMAND },
    );
  });

  it("does not let a configured test command smuggle mutating commands or redirects", () => {
    for (const command of [
      `${TEST_COMMAND}; rm -rf .`,
      `${TEST_COMMAND} && rm -rf .`,
      `${TEST_COMMAND} || rm -rf .`,
      `${TEST_COMMAND} | tee out.txt`,
      `${TEST_COMMAND} | node -e 'process.exit(0)'`,
      `${TEST_COMMAND} > out.txt`,
      `${TEST_COMMAND} >> out.txt`,
      `FOO=1 ${TEST_COMMAND}`,
      `env ${TEST_COMMAND}`,
    ]) {
      assertBlocked(
        "bash",
        { command },
        `smuggled configured command ${JSON.stringify(command)}`,
        { testCommand: TEST_COMMAND },
      );
    }
  });

  it("allows normal configured test command shapes", () => {
    for (const testCommand of [
      "npm test",
      "node --test tests/*.test.mjs",
      "pnpm run test",
      "make test",
    ]) {
      assertAllowed(
        "bash",
        { command: testCommand },
        `normal testCommand ${JSON.stringify(testCommand)}`,
        { testCommand },
      );
    }
  });

  it("refuses hostile configured testCommand shapes", () => {
    const hostile = [
      ["pipe", "npm test | tee out.txt"],
      ["chain with &&", "npm test && rm -rf ."],
      ["chain with ;", "npm test; rm -rf ."],
      ["subshell", "(npm test)"],
      ["command substitution", "npm test $(id)"],
      ["backtick substitution", "npm test `id`"],
      ["redirection", "npm test > out.txt"],
      ["newline injection", "npm test\nrm -rf ."],
      ["unknown runner", "frobnicate --test"],
      ["npm install verb", "npm install"],
      ["npm create verb", "npm create vite"],
      ["pnpm add verb", "pnpm add left-pad"],
      ["mixed-case install verb", "npm INSTALL"],
    ];
    for (const [label, testCommand] of hostile) {
      const reason = assertBlocked(
        "bash",
        { command: testCommand },
        `${label}: hostile testCommand ${JSON.stringify(testCommand)}`,
        { testCommand },
      );
      assert.match(
        reason,
        /workflow\.testCommand is refused/i,
        `${label}: expected refusal naming workflow.testCommand, got: ${reason}`,
      );
    }
  });

  it("refuses bypass forms configured as the workflow testCommand", () => {
    const bypasses = [
      "npx evil-package",
      "npx -p vitest evil",
      "npm exec evil",
      "pnpm dlx evil",
      "bun x evil",
      "npm i",
      "npm ci",
      "make deploy",
      "make clean",
      "node evil.js",
      "python evil.py",
      "python3 -c",
      "go run",
      "cargo run",
      "npm run deploy",
      "npx vitest --fix",
      "npx vitest --write",
      "node --test script.js",
      "pytest --junitxml",
      "make -e test",
      "npm test -- --watch",
      "node --test -- tests/x.test.mjs",
      "pytest -- tests",
      "make -- test",
    ];
    for (const testCommand of bypasses) {
      const reason = assertBlocked(
        "bash",
        { command: testCommand },
        `bypass testCommand ${JSON.stringify(testCommand)}`,
        { testCommand },
      );
      assert.match(
        reason,
        /workflow\.testCommand is refused/i,
        `bypass ${JSON.stringify(testCommand)} should be refused by the grammar: ${reason}`,
      );
    }
  });

  it("accepts safe closed-grammar testCommand shapes", () => {
    for (const testCommand of [
      "npm test",
      "npm run test",
      "node --test --experimental-strip-types tests/x.test.mjs",
      "node --test --experimental-strip-types home/files/agent/tests/*.test.mjs",
      "pytest -q",
      "make test",
      "pnpm run lint",
      "npx vitest",
      "cargo test",
      "go test ./...",
      "bun test",
    ]) {
      assertAllowed(
        "bash",
        { command: testCommand },
        `accepted testCommand ${JSON.stringify(testCommand)}`,
        { testCommand },
      );
    }
  });

  it("allows the configured testCommand with a trailing 2>/dev/null redirect", () => {
    for (const [testCommand, command] of [
      ["npm test", "npm test 2>/dev/null"],
      ["node --test tests/*.test.mjs", "node --test tests/*.test.mjs 2>/dev/null"],
    ]) {
      assertAllowed(
        "bash",
        { command },
        `configured ${JSON.stringify(testCommand)} invoked as ${JSON.stringify(command)}`,
        { testCommand },
      );
    }
  });

  it("still allows read-only utilities when settings has a hostile testCommand", () => {
    for (const hostile of [
      "npm test | tee out.txt",
      "npm test && rm -rf .",
      "npm install",
      "frobnicate --test",
    ]) {
      for (const command of [
        "git status --short",
        "git diff",
        "git log --oneline | head -n 5",
        "ls -la",
        "cat README.md",
        "echo hi",
        "rg foo src",
      ]) {
        assertAllowed(
          "bash",
          { command },
          `read-only ${JSON.stringify(command)} with hostile testCommand ${JSON.stringify(hostile)}`,
          { testCommand: hostile },
        );
      }
    }
  });
});
