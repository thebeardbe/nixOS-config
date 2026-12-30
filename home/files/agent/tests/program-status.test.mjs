// Tests for extensions/subagent/program-status.ts.
//
// OSC 7501 formatting is verified as an exact byte sequence, and the writer's
// TTY / environment gating is exercised by temporarily stubbing stdout and the
// environment with an unconditional restore.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(path.join("extensions", "subagent", "program-status.ts"));
const load = (relative) => import(pathToFileURL(path.join(AGENT_ROOT, relative)).href);

const { formatProgramStatus, writeProgramStatus } = await load(
  path.join("extensions", "subagent", "program-status.ts"),
);

const OSC_START = "\x1b]7501;";
const ST = "\x1b\\";

function restoreProperty(object, name, descriptor) {
  if (descriptor) {
    Object.defineProperty(object, name, descriptor);
  } else {
    delete object[name];
  }
}

function setEnv(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function withStdout(tty, env = {}) {
  const writeDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "write");
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const originalStatus = process.env.PI_PROGRAM_STATUS;
  const originalHerdrId = process.env.HC_TERMINAL_ID;
  const writes = [];

  Object.defineProperty(process.stdout, "write", {
    configurable: true,
    writable: true,
    value(chunk) {
      writes.push(String(chunk));
      return true;
    },
  });
  Object.defineProperty(process.stdout, "isTTY", {
    configurable: true,
    writable: true,
    value: tty,
  });
  setEnv("PI_PROGRAM_STATUS", env.pi);
  setEnv("HC_TERMINAL_ID", env.hc);

  return {
    writes,
    run(fn) {
      try {
        return fn();
      } finally {
        restoreProperty(process.stdout, "write", writeDescriptor);
        restoreProperty(process.stdout, "isTTY", ttyDescriptor);
        setEnv("PI_PROGRAM_STATUS", originalStatus);
        setEnv("HC_TERMINAL_ID", originalHerdrId);
      }
    },
  };
}

function decodeMsg(sequence) {
  const match = sequence.match(/^(\x1b\]7501;.*?)msg=([A-Za-z0-9+/=]+)\x1b\\$/);
  assert.ok(match, `expected a msg= OSC 7501 sequence, got ${JSON.stringify(sequence)}`);
  return Buffer.from(match[2], "base64").toString("utf8");
}

describe("formatProgramStatus", () => {
  it("formats a working report with an exact base64 message", () => {
    assert.equal(
      formatProgramStatus({ state: "working", app: "pi", message: "hello" }),
      `${OSC_START}state=working:app=pi:msg=aGVsbG8=${ST}`,
    );
  });

  it("formats done and idle reports without a message segment", () => {
    assert.equal(formatProgramStatus({ state: "done", app: "pi" }), `${OSC_START}state=done:app=pi${ST}`);
    assert.equal(formatProgramStatus({ state: "idle", app: "pi" }), `${OSC_START}state=idle:app=pi${ST}`);
    assert.equal(
      formatProgramStatus({ state: "done", app: "pi", message: "" }),
      `${OSC_START}state=done:app=pi${ST}`,
    );
  });

  it("always reports app=pi and the requested state", () => {
    for (const state of ["working", "done", "idle"]) {
      const sequence = formatProgramStatus({ state, app: "pi" });
      assert.equal(sequence.startsWith(`${OSC_START}state=${state}:app=pi`), true);
      assert.equal(sequence.endsWith(ST), true);
    }
  });

  it("base64-encodes unicode messages from UTF-8 bytes", () => {
    const message = "héllo \u{1F680} \u4e16\u754c";
    const sequence = formatProgramStatus({ state: "working", app: "pi", message });
    assert.equal(
      sequence,
      `${OSC_START}state=working:app=pi:msg=${Buffer.from(message, "utf8").toString("base64")}${ST}`,
    );
    assert.equal(decodeMsg(sequence), message);
  });

  it("replaces control-character runs with a single space, trims whitespace and omits an empty message", () => {
    const sequence = formatProgramStatus({
      state: "working",
      app: "pi",
      message: "  he\x1bllo\n\x07world\x7f\x9f\u0000  ",
    });
    assert.equal(decodeMsg(sequence), "he llo world");

    const empty = formatProgramStatus({ state: "working", app: "pi", message: " \n\t\x1b " });
    assert.equal(empty, `${OSC_START}state=working:app=pi${ST}`);
  });

  it("keeps 2048 message bytes unchanged and truncates longer ASCII to the cap", () => {
    const exact = formatProgramStatus({ state: "working", app: "pi", message: "a".repeat(2048) });
    assert.equal(decodeMsg(exact), "a".repeat(2048));

    const over = formatProgramStatus({ state: "working", app: "pi", message: "a".repeat(2049) });
    const decoded = decodeMsg(over);
    assert.equal(decoded.length, 2048);
    assert.equal(decoded, "a".repeat(2048));
  });

  it("truncates on a UTF-8 character boundary for multibyte messages", () => {
    const sequence = formatProgramStatus({
      state: "working",
      app: "pi",
      message: "\u00e9".repeat(1025),
    });
    const decoded = decodeMsg(sequence);
    assert.equal(decoded, "\u00e9".repeat(1024));
    assert.equal(Buffer.byteLength(decoded, "utf8"), 2048);
  });

  it("rejects an unsupported state", () => {
    assert.throws(
      () => formatProgramStatus({ state: "busy", app: "pi" }),
      /Unsupported program status state: busy/,
    );
  });
});

describe("writeProgramStatus", () => {
  const status = { state: "working", app: "pi", message: "bg-1 builder" };
  const expected = `${OSC_START}state=working:app=pi:msg=${Buffer.from("bg-1 builder", "utf8").toString("base64")}${ST}`;

  it("never writes in print, json, rpc or unspecified mode even with PI_PROGRAM_STATUS=1 on a TTY", () => {
    for (const mode of ["print", "json", "rpc", undefined]) {
      for (const env of [{ pi: "1" }, { hc: "herdr-test" }, { pi: "1", hc: "herdr-test" }]) {
        const harness = withStdout(true, env);
        const wrote = harness.run(() => writeProgramStatus(status, mode));
        assert.equal(wrote, false, `mode ${String(mode)} must not write`);
        assert.deepEqual(harness.writes, [], `mode ${String(mode)} must not write`);
      }
    }
  });

  it("stays silent in tui mode without opt-in and without HC_TERMINAL_ID", () => {
    const harness = withStdout(true, {});
    const wrote = harness.run(() => writeProgramStatus(status, "tui"));
    assert.equal(wrote, false);
    assert.deepEqual(harness.writes, []);
  });

  it("writes in tui mode when PI_PROGRAM_STATUS is 1 on a TTY", () => {
    const harness = withStdout(true, { pi: "1" });
    const wrote = harness.run(() => writeProgramStatus(status, "tui"));
    assert.equal(wrote, true);
    assert.deepEqual(harness.writes, [expected]);
  });

  it("writes in tui mode when HC_TERMINAL_ID is set on a TTY", () => {
    const harness = withStdout(true, { hc: "herdr-terminal-1" });
    const wrote = harness.run(() => writeProgramStatus(status, "tui"));
    assert.equal(wrote, true);
    assert.deepEqual(harness.writes, [expected]);
  });

  it("does not write when PI_PROGRAM_STATUS is 0 in any mode, including with HC_TERMINAL_ID", () => {
    for (const mode of ["tui", "print", "json", "rpc", undefined]) {
      const harness = withStdout(true, { pi: "0", hc: "herdr-terminal-1" });
      const wrote = harness.run(() => writeProgramStatus(status, mode));
      assert.equal(wrote, false, `mode ${String(mode)} with PI_PROGRAM_STATUS=0 must not write`);
      assert.deepEqual(harness.writes, []);
    }
  });

  it("does not write when stdout is not a TTY in tui mode", () => {
    for (const env of [{ pi: "1" }, { hc: "herdr-test" }, { pi: "1", hc: "herdr-test" }]) {
      const harness = withStdout(false, env);
      const wrote = harness.run(() => writeProgramStatus(status, "tui"));
      assert.equal(wrote, false);
      assert.deepEqual(harness.writes, []);
    }
  });

  it("restores stdout and the environment after gating", () => {
    const isTTYBefore = process.stdout.isTTY;
    const statusBefore = process.env.PI_PROGRAM_STATUS;
    const herdrBefore = process.env.HC_TERMINAL_ID;
    const harness = withStdout(true, { pi: "0", hc: "herdr-test" });
    harness.run(() => writeProgramStatus(status, "tui"));
    assert.equal(process.stdout.isTTY, isTTYBefore);
    assert.equal(process.env.PI_PROGRAM_STATUS, statusBefore);
    assert.equal(process.env.HC_TERMINAL_ID, herdrBefore);
  });
});
