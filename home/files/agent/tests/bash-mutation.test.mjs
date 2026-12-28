// Tests for the shared shell-mutation detector in
// extensions/lib/bash-mutation.ts.
//
// Run with:  node --test tests/*.test.mjs
// The production module is TypeScript; Node imports it directly via type
// stripping. The module is imported dynamically so its location can be
// resolved through agent-root.mjs, which works both from the repository and
// from the deployed ~/.pi/agent store symlinks.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const MARKER = path.join("extensions", "lib", "bash-mutation.ts");
const AGENT_ROOT = resolveAgentRoot([MARKER]);

const { isMutatingBash } = await import(pathToFileURL(path.join(AGENT_ROOT, MARKER)).href);

describe("isMutatingBash mutating commands", () => {
  it("detects git state-changing subcommands", () => {
    for (const command of [
      "git add .",
      "git commit -m 'change'",
      "git push origin main",
      "git checkout -- file.txt",
      "git reset --hard HEAD~1",
    ]) {
      assert.equal(isMutatingBash(command), true, `expected mutating: ${command}`);
    }
  });

  it("detects file creation, removal, copying, moving and permissions changes", () => {
    for (const command of [
      "rm file.txt",
      "rm -rf build/",
      "mv old.txt new.txt",
      "cp a.txt b.txt",
      "mkdir -p out",
      "touch new.txt",
      "tee out.txt",
      "chmod +x script.sh",
    ]) {
      assert.equal(isMutatingBash(command), true, `expected mutating: ${command}`);
    }
  });

  it("detects shell redirection to a file", () => {
    for (const command of [
      "echo hi > out.txt",
      "echo hi >> out.txt",
      "cat input.txt > \"output file.txt\"",
      "printf x 2> err.log",
    ]) {
      assert.equal(isMutatingBash(command), true, `expected mutating: ${command}`);
    }
  });

  it("detects in-place sed edits", () => {
    for (const command of [
      "sed -i 's/a/b/' file.txt",
      "sed -i.bak 's/a/b/' file.txt",
      "sed --in-place 's/a/b/' file.txt",
      "sed --in-place=.bak 's/a/b/' file.txt",
    ]) {
      assert.equal(isMutatingBash(command), true, `expected mutating: ${command}`);
    }
  });

  it("detects package installation and network fetches", () => {
    for (const command of [
      "npm install",
      "pnpm add left-pad",
      "yarn add react",
      "curl https://example.com/file",
      "wget https://example.com/file",
    ]) {
      assert.equal(isMutatingBash(command), true, `expected mutating: ${command}`);
    }
  });

  it("detects a mutating command after a wrapper or in a compound command", () => {
    for (const command of [
      "sudo rm -rf build",
      "env FOO=1 git commit -m x",
      "git status && git add .",
      "echo status; touch x",
    ]) {
      assert.equal(isMutatingBash(command), true, `expected mutating: ${command}`);
    }
  });
});

describe("isMutatingBash non-mutating commands", () => {
  it("allows read-only git subcommands", () => {
    for (const command of [
      "git diff",
      "git log --oneline -5",
      "git status",
      "git show HEAD",
      "git branch --show-current",
    ]) {
      assert.equal(isMutatingBash(command), false, `expected non-mutating: ${command}`);
    }
  });

  it("allows read-only file and search commands", () => {
    for (const command of [
      "grep -rn foo src",
      "ls -la",
      "cat src/app.ts",
      "pwd",
      "sed -n '1,20p' file.txt",
    ]) {
      assert.equal(isMutatingBash(command), false, `expected non-mutating: ${command}`);
    }
  });

  it("allows test and run commands", () => {
    for (const command of [
      "npm test",
      "npm run test",
      "pnpm test",
      "yarn test",
      "node --test tests/foo.test.mjs",
    ]) {
      assert.equal(isMutatingBash(command), false, `expected non-mutating: ${command}`);
    }
  });

  it("allows redirection to /dev/null and descriptor redirection", () => {
    for (const command of [
      "ls >/dev/null",
      "ls > /dev/null",
      "ls 2>/dev/null",
      "echo hi >/dev/null 2>&1",
      "ls 2>&1",
    ]) {
      assert.equal(isMutatingBash(command), false, `expected non-mutating: ${command}`);
    }
  });

  it("treats empty, whitespace and missing commands as non-mutating", () => {
    for (const command of ["", "   ", "\n\t", undefined, null]) {
      assert.equal(
        isMutatingBash(command),
        false,
        `expected non-mutating for ${JSON.stringify(command)}`,
      );
    }
  });
});
