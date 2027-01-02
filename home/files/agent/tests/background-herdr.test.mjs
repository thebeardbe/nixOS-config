// Tests for extensions/subagent/background-herdr.ts: enable/disable gating,
// server detection (runner stubs and a fake hc script on PATH), cached
// positive detection, launch args/name building, address capture and warnings.

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(
  path.join("extensions", "subagent", "background-herdr.ts"),
);
const load = (relative) => import(pathToFileURL(path.join(AGENT_ROOT, relative)).href);

const {
  HERDR_ENV_VAR,
  MIRROR_SCRIPT_PATH,
  isHerdrEnabled,
  parseHerdrServerStatus,
  parseHerdrRunOutput,
  buildHerdrMirrorName,
  buildHerdrMirrorArgs,
  detectHerdrRunning,
  createHerdrMirror,
} = await load(path.join("extensions", "subagent", "background-herdr.ts"));

const tempRoots = [];
const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeFakeHc(dir, body) {
  const file = path.join(dir, "hc");
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

after(() => {
  for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRunner(handler) {
  const calls = [];
  const runner = async (command, args, options) => {
    const call = { command, args: [...args], options };
    calls.push(call);
    return await handler(call);
  };
  return { runner, calls };
}

const STATUS_OK = {
  stdout: '{"core":{"id":"c1","name":"main","pid":123,"state":"live"}}\n',
  stderr: "",
};

describe("herdr enable flag", () => {
  it("matches the documented env variable name", () => {
    assert.equal(HERDR_ENV_VAR, "SUBAGENTS_HERDR");
  });

  it("defaults to enabled and disables only off, 0 or false case-insensitively", () => {
    assert.equal(isHerdrEnabled({}), true);
    for (const value of ["auto", "AUTO", "1", "true", "yes", "on", "", "  "]) {
      assert.equal(isHerdrEnabled({ SUBAGENTS_HERDR: value }), true, `${JSON.stringify(value)} enables`);
    }
    for (const value of ["off", "OFF", " Off ", "0", "false", "FALSE", " False "]) {
      assert.equal(isHerdrEnabled({ SUBAGENTS_HERDR: value }), false, `${JSON.stringify(value)} disables`);
    }
  });
});

describe("herdr status parsing and detection", () => {
  const OBSERVED_REAL_STATUS =
    '{"core":{"id":"56225233b1837178c8b2340001077131","name":"theconstruct"},"finished":1,"live":6,"pid":6031}';

  it("accepts the observed real top-level pid shape and the older core.pid shape", () => {
    assert.equal(parseHerdrServerStatus(OBSERVED_REAL_STATUS), true);
    assert.equal(parseHerdrServerStatus(` ${OBSERVED_REAL_STATUS} \n`), true);
    assert.equal(parseHerdrServerStatus('{"core":{"id":"c1","name":"main"},"pid":123}'), true);
    assert.equal(parseHerdrServerStatus('{"core":{"id":"c1","pid":123}}'), true);
    assert.equal(
      parseHerdrServerStatus('{"core":{"id":"core-1","name":"main","pid":123,"state":"live"}}'),
      true,
    );
    assert.equal(
      parseHerdrServerStatus('{"core":{"id":"core-1","name":"main","pid":123,"state":"RUNNING"}}'),
      true,
    );
    assert.equal(
      parseHerdrServerStatus('{"core":{"id":"c1","name":"main","pid":123,"state":" live "}}'),
      true,
    );
    assert.equal(
      parseHerdrServerStatus(' {"core":{"id":"c1","name":"main","pid":123}} \n'),
      true,
    );
    assert.equal(
      parseHerdrServerStatus('{"core":{"id":"c1","name":"main"},"pid":123,"state":"live"}'),
      true,
    );
  });

  it("rejects malformed, stopped, coreless or partially specified statuses", () => {
    for (const stdout of [
      "{}",
      '{"core":null}',
      '{"core":false}',
      '{"core":true}',
      '{"core":"live"}',
      '{"core":""}',
      '{"core":[]}',
      '{"core":{}}',
      '{"core":{"state":"stopped"}}',
      '{"core":{"id":"x","pid":1,"state":"stopped"}}',
      '{"core":{"id":"c1","pid":123,"state":"stopped"}}',
      '{"core":{"id":"c1","pid":123,"state":"idle"}}',
      '{"core":{"id":"c1","pid":123,"state":1}}',
      '{"core":{"id":"","pid":123}}',
      '{"core":{"id":"   ","pid":123}}',
      '{"core":{"id":42,"pid":123}}',
      '{"core":{"id":"c1"}}',
      '{"core":{"id":"c1","name":"main"}}',
      '{"core":{"id":"c1"},"finished":1,"live":6}',
      '{"core":{"pid":123}}',
      '{"pid":123}',
      '{"core":{"id":"c1"},"pid":123,"state":"stopped"}',
      '{"core":{"id":"c1"},"pid":123,"state":"idle"}',
      '{"core":{"id":"c1"},"pid":123,"state":1}',
      '{"core":{"id":"c1","pid":123},"state":"stopped"}',
      '{"core":{"id":"c1"},"pid":0}',
      '{"core":{"id":"c1"},"pid":-1}',
      '{"core":{"id":"c1"},"pid":"123"}',
      '{"core":{"id":"c1"},"pid":null}',
      '{"core":{"id":"c1","pid":"123"}}',
      '{"core":{"id":"c1","pid":0}}',
      '{"core":{"id":"c1","pid":-1}}',
      '{"core":{"id":"c1","pid":null}}',
      "[]",
      "true",
      "null",
      "not json",
      "",
    ]) {
      assert.equal(parseHerdrServerStatus(stdout), false, `${JSON.stringify(stdout)} is not running`);
    }
  });

  it("detectHerdrRunning calls hc server status --json and returns true for live JSON", async () => {
    const { runner, calls } = makeRunner(async () => STATUS_OK);
    const env = { PATH: "/custom", HC_TERMINAL_ID: "term-1" };
    assert.equal(await detectHerdrRunning({ env, runner, timeoutMs: 321 }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "hc");
    assert.deepEqual(calls[0].args, ["server", "status", "--json"]);
    assert.equal(calls[0].options.env, env);
    assert.equal(calls[0].options.timeoutMs, 321);
  });

  it("detectHerdrRunning accepts the observed real server status shape", async () => {
    const { runner } = makeRunner(async () => ({
      stdout: `${OBSERVED_REAL_STATUS}\n`,
      stderr: "",
      exitCode: 0,
    }));
    assert.equal(await detectHerdrRunning({ env: {}, runner }), true);
  });

  it("detectHerdrRunning uses the default 2000ms timeout", async () => {
    const { runner, calls } = makeRunner(async () => STATUS_OK);
    await detectHerdrRunning({ env: {}, runner });
    assert.equal(calls[0].options.timeoutMs, 2_000);
  });

  it("detectHerdrRunning returns false for non-zero exit, non-JSON output, stopped core or missing hc", async () => {
    for (const scenario of [
      async () => {
        throw new Error("Command failed: hc server status --json");
      },
      async () => ({ stdout: "not json\n", stderr: "" }),
      async () => ({ stdout: '{"core":null}\n', stderr: "" }),
      async () => ({ stdout: "", stderr: "error" }),
      async () => ({ stdout: STATUS_OK.stdout, stderr: "", exitCode: 1 }),
      async () => ({ stdout: '{"core":true}\n', stderr: "", exitCode: 0 }),
      async () => ({ stdout: '{"core":{}}\n', stderr: "", exitCode: 0 }),
      async () => ({
        stdout: '{"core":{"id":"x","pid":1,"state":"stopped"}}\n',
        stderr: "",
        exitCode: 0,
      }),
      async () => ({
        stdout: '{"core":{"id":"x"},"pid":1,"state":"stopped"}\n',
        stderr: "",
        exitCode: 0,
      }),
      async () => ({
        stdout: '{"core":{"id":"x"}}\n',
        stderr: "",
        exitCode: 0,
      }),
    ]) {
      const { runner } = makeRunner(scenario);
      assert.equal(await detectHerdrRunning({ env: {}, runner }), false);
    }
  });

  it("detects a fake hc script on PATH: running JSON exit 0, non-zero, non-JSON and missing", async () => {
    const dir = makeTempDir("fake-hc-");
    const env = { ...process.env, PATH: dir };

    writeFakeHc(
      dir,
      `if [ "$1" != "server" ] || [ "$2" != "status" ] || [ "$3" != "--json" ]; then exit 4; fi
printf '%s\\n' '${OBSERVED_REAL_STATUS}'
exit 0`,
    );
    assert.equal(await detectHerdrRunning({ env, timeoutMs: 2_000 }), true);

    writeFakeHc(dir, `printf '%s\\n' '{"core":{"id":"c1","pid":123,"state":"live"}}'; exit 0`);
    assert.equal(await detectHerdrRunning({ env, timeoutMs: 2_000 }), true);

    writeFakeHc(dir, `printf '%s\\n' '{"core":{"id":"c1"},"pid":123,"state":"stopped"}'; exit 0`);
    assert.equal(await detectHerdrRunning({ env, timeoutMs: 2_000 }), false);

    writeFakeHc(dir, `printf '%s\\n' '{"core":{"id":"c1"}}'; exit 0`);
    assert.equal(await detectHerdrRunning({ env, timeoutMs: 2_000 }), false);

    writeFakeHc(dir, `printf '%s\\n' '{"core":{"id":"c1","pid":123}}'; exit 1`);
    assert.equal(await detectHerdrRunning({ env, timeoutMs: 2_000 }), false);

    writeFakeHc(dir, `printf 'not json\\n'; exit 0`);
    assert.equal(await detectHerdrRunning({ env, timeoutMs: 2_000 }), false);

    writeFakeHc(dir, `printf '%s\\n' '{"core":{}}'; exit 0`);
    assert.equal(await detectHerdrRunning({ env, timeoutMs: 2_000 }), false);

    fs.unlinkSync(path.join(dir, "hc"));
    assert.equal(await detectHerdrRunning({ env, timeoutMs: 2_000 }), false);
  });
});

describe("herdr run output parsing", () => {
  it("parses address and optional parent, trimming both", () => {
    assert.deepEqual(parseHerdrRunOutput('{"address":" t39 ","parent":" t1 ","state":"live"}'), {
      address: "t39",
      parent: "t1",
    });
    assert.deepEqual(parseHerdrRunOutput('{"address":"t39"}'), { address: "t39" });
    assert.deepEqual(parseHerdrRunOutput('{"address":"t39","parent":"  "}'), { address: "t39" });
  });

  it("rejects malformed or addressless output", () => {
    for (const stdout of [
      "",
      "not json",
      "[]",
      '{"parent":"t1"}',
      '{"address":""}',
      '{"address":"   "}',
      '{"address":42}',
    ]) {
      assert.equal(parseHerdrRunOutput(stdout), undefined, `${JSON.stringify(stdout)} is invalid`);
    }
  });
});

describe("herdr mirror naming and launch args", () => {
  it("builds sanitized hc names within 1-32 characters", () => {
    assert.equal(buildHerdrMirrorName("inst-1", "bg-3", "builder"), "sub-inst-1-bg-3-builder");
    assert.equal(
      buildHerdrMirrorName("INST 1/2", "BG 3/4", "My Agent!"),
      "sub-inst-1-2-bg-3-4-my-agent",
    );
    assert.equal(buildHerdrMirrorName("", "", ""), "sub-inst-run-agent");
    assert.equal(buildHerdrMirrorName("---", "---", "---"), "sub-inst-run-agent");

    const longRun = buildHerdrMirrorName("inst-a", `bg-${"a".repeat(40)}`, "builder");
    assert.equal(longRun.length, 32);
    assert.equal(longRun.startsWith("sub-"), true);

    const longAgent = buildHerdrMirrorName("inst-a", "bg-3", "X".repeat(40));
    assert.equal(longAgent, `sub-inst-a-bg-3-${"x".repeat(16)}`);
    assert.equal(longAgent.length, 32);

    for (const name of [
      buildHerdrMirrorName("inst-1", "bg-3", "builder"),
      buildHerdrMirrorName("INST 1/2", "BG 3/4", "My Agent!"),
      longRun,
      longAgent,
      buildHerdrMirrorName("", "", ""),
    ]) {
      assert.match(name, /^[a-z0-9_-]{1,32}$/);
    }
  });

  it("separates mirror names for different instances with the same runId and stays stable", () => {
    const first = buildHerdrMirrorName("inst-a", "bg-7", "builder");
    const second = buildHerdrMirrorName("inst-b", "bg-7", "builder");
    assert.equal(first, "sub-inst-a-bg-7-builder");
    assert.equal(second, "sub-inst-b-bg-7-builder");
    assert.notEqual(first, second);
    assert.equal(buildHerdrMirrorName("inst-a", "bg-7", "builder"), first);
    assert.equal(buildHerdrMirrorName("inst-b", "bg-7", "builder"), second);
  });

  it("keeps the sub- prefix, 32-char cap and charset for long agent names across instances", () => {
    const names = ["inst-a", "inst-b"].map((instanceId) =>
      buildHerdrMirrorName(instanceId, "bg-7", "VeryLongAgentName".repeat(5)),
    );
    assert.notEqual(names[0], names[1]);
    for (const name of names) {
      assert.equal(name.startsWith("sub-"), true, `${name} keeps the sub- prefix`);
      assert.ok(name.length <= 32, `${name} is at most 32 chars`);
      assert.match(name, /^[a-z0-9_-]+$/);
      assert.equal(name.length, 32);
    }
  });

  it("truncates a long instance id while keeping distinct run suffixes, the sub- prefix and charset", () => {
    const instanceId = `inst-${"x".repeat(48)}`;
    const first = buildHerdrMirrorName(instanceId, "bg-41", "builder");
    const second = buildHerdrMirrorName(instanceId, "bg-42", "builder");
    assert.notEqual(first, second);
    for (const [name, runId] of [
      [first, "bg-41"],
      [second, "bg-42"],
    ]) {
      assert.ok(name.length <= 32, `${name} is at most 32 chars`);
      assert.equal(name.startsWith("sub-"), true, `${name} keeps the sub- prefix`);
      assert.equal(name.endsWith(`-${runId}`), true, `${name} keeps the run id suffix`);
      assert.match(name, /^[a-z0-9_-]+$/);
    }
  });

  it("builds the mirror command without --no-parent and with the node/mirror/instanceId/runId tail", () => {
    const args = buildHerdrMirrorArgs({
      instanceId: "inst-a",
      runId: "bg-3",
      firstAgent: "builder",
      cwd: "/work/project",
      nodePath: "/usr/bin/node",
      mirrorScriptPath: "/ext/mirror.ts",
    });
    assert.deepEqual(args, [
      "run",
      "--bg",
      "--json",
      "--rm",
      "--name",
      "sub-inst-a-bg-3-builder",
      "--cwd",
      "/work/project",
      "/usr/bin/node",
      "--experimental-strip-types",
      "/ext/mirror.ts",
      "inst-a",
      "bg-3",
    ]);
    assert.equal(args.includes("--no-parent"), false);
  });

  it("defaults nodePath to process.execPath and mirrorScriptPath to the shipped mirror", () => {
    const args = buildHerdrMirrorArgs({
      instanceId: "inst-a",
      runId: "bg-7",
      firstAgent: "scout",
      cwd: "/work",
    });
    assert.equal(args[8], process.execPath);
    assert.equal(args[9], "--experimental-strip-types");
    assert.equal(args[10], MIRROR_SCRIPT_PATH);
    assert.equal(args[11], "inst-a");
    assert.equal(args[12], "bg-7");
    assert.equal(path.isAbsolute(MIRROR_SCRIPT_PATH), true);
    assert.equal(MIRROR_SCRIPT_PATH.endsWith(`${path.sep}mirror.ts`), true);
  });
});

describe("herdr mirror controller", () => {
  it("requires a non-empty instanceId option", () => {
    for (const options of [
      {},
      { env: {} },
      { env: {}, instanceId: "" },
      { env: {}, instanceId: undefined },
    ]) {
      assert.throws(
        () => createHerdrMirror(options),
        /createHerdrMirror requires the "instanceId" option/,
      );
    }
  });

  it("does nothing synchronously when SUBAGENTS_HERDR disables it", () => {
    for (const value of ["off", "0", "false", "FALSE"]) {
      const { runner, calls } = makeRunner(async () => {
        throw new Error("runner must not be called when disabled");
      });
      const controller = createHerdrMirror({ env: { SUBAGENTS_HERDR: value }, runner, instanceId: "inst-test" });
      let warned = false;
      let addressed = false;
      controller.launch({
        target: { runId: "bg-1", firstAgent: "builder", cwd: "/work" },
        warn: () => {
          warned = true;
        },
        onAddress: () => {
          addressed = true;
        },
      });
      assert.equal(calls.length, 0);
      assert.equal(warned, false);
      assert.equal(addressed, false);
    }
  });

  it("is silent when hc is missing or the core is not running", async () => {
    for (const handler of [
      async () => {
        throw new Error("ENOENT");
      },
      async () => ({ stdout: "{}\n", stderr: "" }),
      async () => ({ stdout: '{"core":true}\n', stderr: "" }),
      async () => ({ stdout: '{"core":{}}\n', stderr: "" }),
      async () => ({ stdout: '{"core":{"id":"x","pid":1,"state":"stopped"}}\n', stderr: "" }),
      async () => ({ stdout: "not json\n", stderr: "" }),
    ]) {
      const { runner, calls } = makeRunner(handler);
      const controller = createHerdrMirror({ env: {}, runner, instanceId: "inst-test" });
      let warned = false;
      let addressed = false;
      controller.launch({
        target: { runId: "bg-1", firstAgent: "builder", cwd: "/work" },
        warn: () => {
          warned = true;
        },
        onAddress: () => {
          addressed = true;
        },
      });
      await flush();
      assert.equal(calls.length, 1, "only the status check runs");
      assert.equal(calls[0].command, "hc");
      assert.deepEqual(calls[0].args, ["server", "status", "--json"]);
      assert.equal(warned, false);
      assert.equal(addressed, false);
    }
  });

  it("launches the mirror with inherited env and captures the returned address", async () => {
    const env = { PATH: "/fake/bin", HC_TERMINAL_ID: "term-1", EXTRA: "yes" };
    const { runner, calls } = makeRunner(async (call) => {
      if (call.args[1] === "status") return STATUS_OK;
      return { stdout: '{"address":"t42","parent":"t1","state":"live"}\n', stderr: "" };
    });
    const controller = createHerdrMirror({
      env,
      runner,
      nodePath: "/node/bin",
      mirrorScriptPath: "/ext/mirror.ts",
      statusTimeoutMs: 123,
      launchTimeoutMs: 456,
      instanceId: "inst-3",
    });
    let warning;
    let address;
    await new Promise((resolve) => {
      controller.launch({
        target: { runId: "bg-3", firstAgent: "builder", cwd: "/work" },
        warn: (message) => {
          warning = message;
        },
        onAddress: (value) => {
          address = value;
          resolve();
        },
      });
    });

    assert.equal(warning, undefined);
    assert.equal(address, "t42");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args, ["server", "status", "--json"]);
    assert.equal(calls[0].options.timeoutMs, 123);
    assert.equal(calls[0].options.env, env);

    const launchCall = calls[1];
    assert.equal(launchCall.command, "hc");
    assert.deepEqual(
      launchCall.args,
      buildHerdrMirrorArgs({
        instanceId: "inst-3",
        runId: "bg-3",
        firstAgent: "builder",
        cwd: "/work",
        nodePath: "/node/bin",
        mirrorScriptPath: "/ext/mirror.ts",
      }),
    );
    assert.equal(launchCall.args.at(-2), "inst-3");
    assert.equal(launchCall.args.at(-1), "bg-3");
    assert.equal(launchCall.args.includes("--no-parent"), false);
    assert.equal(launchCall.options.timeoutMs, 456);
    assert.equal(launchCall.options.env, env);
    assert.equal(launchCall.options.env.HC_TERMINAL_ID, "term-1");
  });

  it("launches distinct mirror names for different instances sharing one runId", async () => {
    const names = [];
    for (const instanceId of ["inst-a", "inst-b"]) {
      const { runner, calls } = makeRunner(async (call) => {
        if (call.args[1] === "status") return STATUS_OK;
        return { stdout: '{"address":"t42"}\n', stderr: "" };
      });
      const controller = createHerdrMirror({ env: {}, runner, instanceId });
      await new Promise((resolve, reject) => {
        controller.launch({
          target: { runId: "bg-5", firstAgent: "builder", cwd: "/work" },
          warn: (message) => reject(new Error(message)),
          onAddress: resolve,
        });
      });
      const launchCall = calls[1];
      assert.equal(launchCall.args.at(-2), instanceId);
      assert.equal(launchCall.args.at(-1), "bg-5");
      names.push(launchCall.args[launchCall.args.indexOf("--name") + 1]);
    }
    assert.notEqual(names[0], names[1]);
    assert.equal(names[0], "sub-inst-a-bg-5-builder");
    assert.equal(names[1], "sub-inst-b-bg-5-builder");
  });

  it("caches a positive detection per session and re-checks after resetSession", async () => {
    let statusCount = 0;
    let launchCount = 0;
    const { runner } = makeRunner(async (call) => {
      if (call.args[1] === "status") {
        statusCount += 1;
        return STATUS_OK;
      }
      launchCount += 1;
      return { stdout: JSON.stringify({ address: `t${launchCount}` }), stderr: "" };
    });
    const controller = createHerdrMirror({ env: {}, runner, instanceId: "inst-test" });
    const launchOnce = (runId) =>
      new Promise((resolve, reject) => {
        controller.launch({
          target: { runId, firstAgent: "builder", cwd: "/work" },
          warn: (message) => reject(new Error(message)),
          onAddress: resolve,
        });
      });

    assert.equal(await launchOnce("bg-1"), "t1");
    assert.equal(await launchOnce("bg-2"), "t2");
    assert.equal(statusCount, 1, "positive detection is cached");
    assert.equal(launchCount, 2);

    controller.resetSession();
    assert.equal(await launchOnce("bg-3"), "t3");
    assert.equal(statusCount, 2, "resetSession forces a re-check");
    assert.equal(launchCount, 3);
  });

  it("shares an in-flight detection between concurrent launches", async () => {
    let releaseStatus;
    const statusGate = new Promise((resolve) => {
      releaseStatus = resolve;
    });
    let statusCount = 0;
    let launchCount = 0;
    const { runner } = makeRunner(async (call) => {
      if (call.args[1] === "status") {
        statusCount += 1;
        await statusGate;
        return STATUS_OK;
      }
      launchCount += 1;
      return { stdout: JSON.stringify({ address: `t${launchCount}` }), stderr: "" };
    });
    const controller = createHerdrMirror({ env: {}, runner, instanceId: "inst-test" });
    const launchOnce = (runId) =>
      new Promise((resolve, reject) => {
        controller.launch({
          target: { runId, firstAgent: "builder", cwd: "/work" },
          warn: (message) => reject(new Error(message)),
          onAddress: resolve,
        });
      });

    const first = launchOnce("bg-1");
    const second = launchOnce("bg-2");
    assert.equal(statusCount, 1);
    releaseStatus();
    const addresses = await Promise.all([first, second]);
    assert.deepEqual(addresses.sort(), ["t1", "t2"]);
    assert.equal(statusCount, 1, "concurrent launches share one detection");
    assert.equal(launchCount, 2);
  });

  it("warns once on launch failure and re-checks hc on the next run", async () => {
    let statusCount = 0;
    let launchCount = 0;
    const { runner } = makeRunner(async (call) => {
      if (call.args[1] === "status") {
        statusCount += 1;
        return STATUS_OK;
      }
      launchCount += 1;
      if (launchCount === 1) throw new Error("hc boom");
      return { stdout: '{"address":"t9"}', stderr: "" };
    });
    const controller = createHerdrMirror({ env: {}, runner, instanceId: "inst-test" });
    const warnings = [];
    let resolveWarn;
    const warned = new Promise((resolve) => {
      resolveWarn = resolve;
    });
    controller.launch({
      target: { runId: "bg-1", firstAgent: "builder", cwd: "/work" },
      warn: (message) => {
        warnings.push(message);
        resolveWarn();
      },
      onAddress: () => assert.fail("a failed launch must not report an address"),
    });
    await warned;
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Background run bg-1: herdr mirror launch failed/);
    assert.match(warnings[0], /hc boom/);
    assert.match(warnings[0], /continuing without a mirror/);

    const address = await new Promise((resolve, reject) => {
      controller.launch({
        target: { runId: "bg-2", firstAgent: "builder", cwd: "/work" },
        warn: (message) => reject(new Error(message)),
        onAddress: resolve,
      });
    });
    assert.equal(address, "t9");
    assert.equal(statusCount, 2, "a launch failure clears the cached positive detection");
    assert.equal(launchCount, 2);
  });

  it("warns once on unexpected launch output and re-checks hc on the next run", async () => {
    let statusCount = 0;
    let launchCount = 0;
    const { runner } = makeRunner(async (call) => {
      if (call.args[1] === "status") {
        statusCount += 1;
        return STATUS_OK;
      }
      launchCount += 1;
      if (launchCount === 1) return { stdout: "not json\n", stderr: "" };
      return { stdout: '{"address":"t10"}', stderr: "" };
    });
    const controller = createHerdrMirror({ env: {}, runner, instanceId: "inst-test" });
    const warnings = [];
    let resolveWarn;
    const warned = new Promise((resolve) => {
      resolveWarn = resolve;
    });
    controller.launch({
      target: { runId: "bg-1", firstAgent: "builder", cwd: "/work" },
      warn: (message) => {
        warnings.push(message);
        resolveWarn();
      },
      onAddress: () => assert.fail("invalid output must not report an address"),
    });
    await warned;
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /hc returned unexpected output/);
    assert.match(warnings[0], /continuing without a mirror/);

    const address = await new Promise((resolve, reject) => {
      controller.launch({
        target: { runId: "bg-2", firstAgent: "builder", cwd: "/work" },
        warn: (message) => reject(new Error(message)),
        onAddress: resolve,
      });
    });
    assert.equal(address, "t10");
    assert.equal(statusCount, 2);
  });
});
