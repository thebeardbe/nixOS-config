// Tests for the git hook dispatcher in home/files/git-hooks/pre-push and its
// deployment under every hook name in home/home.nix.
//
// Every runtime test uses a throwaway git repository and a hermetic copy of
// the hook whose gate path is rewritten to a temporary recording script. The
// real installed push-gate path (pi's git package install under
// ~/.pi/agent/git) is never touched.
//
// Run with:  node --test tests/*.test.mjs

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { resolveRepoRoot } from "./agent-root.mjs";

const REPO_ROOT = resolveRepoRoot();
const REPO_ONLY_SKIP =
  "repository checkout not available (no home/home.nix found from the test, agent or working directory); skipping repo-only git hook test";
const HOME_NIX = REPO_ROOT === null ? null : path.join(REPO_ROOT, "home", "home.nix");
const PRE_PUSH =
  REPO_ROOT === null ? null : path.join(REPO_ROOT, "home", "files", "git-hooks", "pre-push");
const ORIGINAL_GATE = "$HOME/.pi/agent/git/sellars/git/pi-workflow/bin/push-gate.ts";

function skipWithoutRepo(t) {
  if (REPO_ROOT === null) {
    t.skip(REPO_ONLY_SKIP);
    return true;
  }
  return false;
}

function shq(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function writeExecutable(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

function initRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-hook-dispatch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const init = spawnSync("git", ["init", "-q"], { cwd: repo, encoding: "utf8" });
  assert.equal(init.error, undefined, `git init failed to spawn: ${init.error}`);
  assert.equal(init.status, 0, `git init failed: ${init.stderr}`);
  return { dir, repo };
}

function installHookCopy(api, { name = "pre-push", gatePath } = {}) {
  let content = fs.readFileSync(PRE_PUSH, "utf8");
  if (gatePath !== undefined) {
    assert.ok(content.includes(ORIGINAL_GATE), "hook must contain the known gate path");
    content = content.replaceAll(ORIGINAL_GATE, gatePath);
  }
  const hookPath = path.join(api.repo, "deployed-hooks", name);
  writeExecutable(hookPath, content);
  return hookPath;
}

function installRepoHook(repo, name, script) {
  const hookPath = path.join(repo, ".git", "hooks", name);
  writeExecutable(hookPath, script);
  return hookPath;
}

function makeRecordingGate(api, { recordFile, logFile, exitCode = 0 } = {}) {
  const gatePath = path.join(api.dir, "fake-gate.mjs");
  const script = [
    'import fs from "node:fs";',
    `const recordFile = ${JSON.stringify(recordFile ?? null)};`,
    `const logFile = ${JSON.stringify(logFile ?? null)};`,
    `const exitCode = ${Number(exitCode)};`,
    "const args = process.argv.slice(2);",
    'const stdin = fs.readFileSync(0, "utf8");',
    'if (logFile !== null) fs.appendFileSync(logFile, "gate\\n");',
    "if (recordFile !== null) fs.writeFileSync(recordFile, JSON.stringify({ args, stdin }));",
    "process.exit(exitCode);",
  ].join("\n");
  fs.writeFileSync(gatePath, script + "\n");
  return gatePath;
}

function runHook(hookPath, repo, args = [], input = "") {
  return spawnSync("bash", [hookPath, ...args], {
    cwd: repo,
    input,
    encoding: "utf8",
    timeout: 10000,
  });
}

describe("git hook deployment", () => {
  it("deploys one executable source as all 28 hook names in home.nix", (t) => {
    if (skipWithoutRepo(t)) return;
    const stat = fs.statSync(PRE_PUSH);
    assert.ok(stat.isFile(), "pre-push source must be a regular file");
    assert.notEqual(
      stat.mode & 0o111,
      0,
      `pre-push source must be executable, got ${(stat.mode & 0o777).toString(8)}`,
    );

    const homeNix = fs.readFileSync(HOME_NIX, "utf8");
    const namesMatch = homeNix.match(/gitHookNames\s*=\s*\[([\s\S]*?)\];/);
    assert.ok(namesMatch, "home.nix must declare gitHookNames");
    const names = [...namesMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    assert.equal(
      names.length,
      28,
      `expected 28 hook names, got ${names.length}: ${names.join(", ")}`,
    );
    assert.equal(new Set(names).size, 28, "hook names must be unique");
    assert.ok(names.includes("pre-push"), "hook names must include pre-push");

    const serverSideHooks = [
      "pre-receive",
      "update",
      "proc-receive",
      "post-receive",
      "post-update",
      "reference-transaction",
      "push-to-checkout",
    ];
    const otherRequiredHooks = [
      "sendemail-validate",
      "fsmonitor-watchman",
      "p4-changelist",
      "p4-prepare-changelist",
      "p4-post-changelist",
      "p4-pre-submit",
    ];
    for (const hook of [...serverSideHooks, ...otherRequiredHooks]) {
      assert.ok(
        names.includes(hook),
        `hook names must include ${hook}, got: ${names.join(", ")}`,
      );
    }

    // All documented git 2.56.1 hook names: no bogus entries may remain.
    const documentedHooks = [
      "applypatch-msg",
      "pre-applypatch",
      "post-applypatch",
      "pre-commit",
      "pre-merge-commit",
      "prepare-commit-msg",
      "commit-msg",
      "post-commit",
      "pre-rebase",
      "post-checkout",
      "post-merge",
      "pre-push",
      ...serverSideHooks,
      "pre-auto-gc",
      "post-rewrite",
      "sendemail-validate",
      "fsmonitor-watchman",
      "p4-changelist",
      "p4-prepare-changelist",
      "p4-post-changelist",
      "p4-pre-submit",
      "post-index-change",
    ];
    assert.deepEqual(
      [...names].sort(),
      [...documentedHooks].sort(),
      "hook names must match the documented git hooks exactly",
    );
    assert.equal(names.includes("p4-review"), false, "bogus p4-review hook must not be present");
    const p4Names = names.filter((name) => name.startsWith("p4-")).sort();
    assert.deepEqual(
      p4Names,
      [
        "p4-changelist",
        "p4-post-changelist",
        "p4-pre-submit",
        "p4-prepare-changelist",
      ],
      "only the four documented p4-* hooks may be present",
    );

    const mapping = homeNix.match(
      /lib\.listToAttrs\s*\(\s*map\s*\(\s*hook\s*:\s*\{([\s\S]*?)\}\s*\)\s*gitHookNames\s*\)/,
    );
    assert.ok(mapping, "home.nix must map gitHookNames through lib.listToAttrs");
    const mappingBody = mapping[1];
    assert.match(
      mappingBody,
      /name\s*=\s*"\.config\/git\/hooks\/\$\{hook\}"/,
      "each hook must deploy to .config/git/hooks/${hook}",
    );
    assert.match(mappingBody, /executable\s*=\s*true/, "deployed hooks must be executable");
    const sourceMatch = mappingBody.match(/source\s*=\s*([^;]+);/);
    assert.ok(sourceMatch, "hook mapping must declare a source");
    const source = sourceMatch[1].trim();
    assert.equal(
      path.resolve(path.dirname(HOME_NIX), source),
      PRE_PUSH,
      "mapped source must resolve to home/files/git-hooks/pre-push",
    );
    assert.equal(
      path.relative(path.dirname(HOME_NIX), path.resolve(path.dirname(HOME_NIX), source)),
      path.join("files", "git-hooks", "pre-push"),
      "all hooks must use the one dispatcher source under home/files/git-hooks",
    );
  });
});

describe("git hook dispatcher pre-push behaviour", () => {
  it("preserves a failing repo hook exit code and does not run the gate", (t) => {
    if (skipWithoutRepo(t)) return;
    const api = initRepo(t);
    const recordFile = path.join(api.dir, "gate.json");
    const gate = makeRecordingGate(api, { recordFile });
    const hook = installHookCopy(api, { name: "pre-push", gatePath: gate });
    installRepoHook(api.repo, "pre-push", "#!/usr/bin/env bash\nexit 42\n");

    const res = runHook(
      hook,
      api.repo,
      ["origin", "https://example.com/repo.git"],
      "refs/heads/main 1111111 refs/heads/main 2222222\n",
    );
    assert.equal(res.error, undefined, `spawn failed: ${res.error}`);
    assert.equal(res.status, 42, `expected repo hook exit code 42, stderr: ${res.stderr}`);
    assert.equal(fs.existsSync(recordFile), false, "gate must not run after a failing repo hook");
  });

  it("runs the repo hook first, then the gate with args and stdin intact", (t) => {
    if (skipWithoutRepo(t)) return;
    const api = initRepo(t);
    const logFile = path.join(api.dir, "order.log");
    const recordFile = path.join(api.dir, "gate.json");
    const repoArgsFile = path.join(api.dir, "repo-args.txt");
    const repoStdinFile = path.join(api.dir, "repo-stdin.txt");
    const gate = makeRecordingGate(api, { recordFile, logFile });
    const hook = installHookCopy(api, { name: "pre-push", gatePath: gate });
    installRepoHook(
      api.repo,
      "pre-push",
      [
        "#!/usr/bin/env bash",
        `printf 'repo\\n' >> ${shq(logFile)}`,
        `printf '%s\\n' "$@" > ${shq(repoArgsFile)}`,
        `cat > ${shq(repoStdinFile)}`,
        "exit 0",
        "",
      ].join("\n"),
    );

    const args = ["origin", "https://example.com/repo.git"];
    const input = "refs/heads/main 1111111 refs/heads/main 2222222\n";
    const res = runHook(hook, api.repo, args, input);
    assert.equal(res.error, undefined, `spawn failed: ${res.error}`);
    assert.equal(res.status, 0, `expected success, stderr: ${res.stderr}`);

    const log = fs.readFileSync(logFile, "utf8").trim().split("\n");
    assert.deepEqual(log, ["repo", "gate"], "repo hook must run before the gate");
    assert.equal(fs.readFileSync(repoArgsFile, "utf8"), `${args.join("\n")}\n`);
    assert.equal(fs.readFileSync(repoStdinFile, "utf8"), input);
    const gateRecord = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    assert.deepEqual(gateRecord.args, args);
    assert.equal(gateRecord.stdin, input);
  });

  it("runs the gate when the repo hook is missing", (t) => {
    if (skipWithoutRepo(t)) return;
    const api = initRepo(t);
    const recordFile = path.join(api.dir, "gate.json");
    const gate = makeRecordingGate(api, { recordFile });
    const hook = installHookCopy(api, { name: "pre-push", gatePath: gate });
    assert.equal(
      fs.existsSync(path.join(api.repo, ".git", "hooks", "pre-push")),
      false,
      "fixture must not have a repo pre-push hook",
    );

    const args = ["origin", "https://example.com/repo.git"];
    const input = "refs/heads/main 1111111 refs/heads/main 2222222\n";
    const res = runHook(hook, api.repo, args, input);
    assert.equal(res.error, undefined, `spawn failed: ${res.error}`);
    assert.equal(res.status, 0, `expected success, stderr: ${res.stderr}`);
    const gateRecord = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    assert.deepEqual(gateRecord.args, args);
    assert.equal(gateRecord.stdin, input);
  });

  it("exits non-zero with a clear message when the gate file is missing", (t) => {
    if (skipWithoutRepo(t)) return;
    const api = initRepo(t);
    const missingGate = path.join(api.dir, "missing-push-gate.ts");
    assert.equal(fs.existsSync(missingGate), false, "fixture gate path must not exist");
    const hook = installHookCopy(api, { name: "pre-push", gatePath: missingGate });

    const res = runHook(
      hook,
      api.repo,
      ["origin", "https://example.com/repo.git"],
      "refs/heads/main 1111111 refs/heads/main 2222222\n",
    );
    assert.equal(res.error, undefined, `spawn failed: ${res.error}`);
    assert.notEqual(res.status, 0, "hook must fail closed when the gate is missing");
    assert.match(res.stderr, /not found/i);
    assert.match(res.stderr, /refusing to push/i);
    assert.ok(
      res.stderr.includes(missingGate),
      `stderr should name the missing gate path, got: ${res.stderr}`,
    );
  });
});

describe("git hook dispatcher chaining for non-pre-push names", () => {
  it("chains only the repo hook and never runs the gate", (t) => {
    if (skipWithoutRepo(t)) return;
    const api = initRepo(t);
    const recordFile = path.join(api.dir, "gate.json");
    const logFile = path.join(api.dir, "repo.log");
    const gate = makeRecordingGate(api, { recordFile });
    const hook = installHookCopy(api, { name: "pre-commit", gatePath: gate });
    installRepoHook(
      api.repo,
      "pre-commit",
      `#!/usr/bin/env bash\nprintf 'repo %s\\n' "$*" >> ${shq(logFile)}\n`,
    );

    const res = runHook(hook, api.repo, ["arg1", "arg2"]);
    assert.equal(res.error, undefined, `spawn failed: ${res.error}`);
    assert.equal(res.status, 0, `expected success, stderr: ${res.stderr}`);
    assert.equal(fs.readFileSync(logFile, "utf8"), "repo arg1 arg2\n");
    assert.equal(fs.existsSync(recordFile), false, "gate must not run for non-pre-push hooks");
  });

  it("exits 0 when a non-pre-push hook has no repo hook", (t) => {
    if (skipWithoutRepo(t)) return;
    const api = initRepo(t);
    const recordFile = path.join(api.dir, "gate.json");
    const gate = makeRecordingGate(api, { recordFile });
    const hook = installHookCopy(api, { name: "commit-msg", gatePath: gate });

    const res = runHook(hook, api.repo, ["COMMIT_EDITMSG"]);
    assert.equal(res.error, undefined, `spawn failed: ${res.error}`);
    assert.equal(res.status, 0, `expected success, stderr: ${res.stderr}`);
    assert.equal(fs.existsSync(recordFile), false, "gate must not run for non-pre-push hooks");
  });
});
