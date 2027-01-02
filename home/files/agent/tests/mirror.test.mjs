// Tests for extensions/subagent/mirror.ts pure log parsing/frame rendering and
// the shared pi-subagent OSC 7501 sequences. The pure tests never touch /tmp;
// the spawned validation tests create unique temporary logs under
// /tmp/pi-subagents and remove them in finally blocks.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(path.join("extensions", "subagent", "mirror.ts"));
const load = (relative) => import(pathToFileURL(path.join(AGENT_ROOT, relative)).href);

const {
  parseProgressLog,
  renderMirrorFrame,
  resolveMirrorTimeouts,
  mirrorTimeoutReason,
  DEFAULT_MIRROR_MAX_MS,
  DEFAULT_MIRROR_STALL_MS,
  MIRROR_MAX_MS_ENV,
  MIRROR_STALL_MS_ENV,
} = await load(path.join("extensions", "subagent", "mirror.ts"));
const MIRROR_FILE = path.join(AGENT_ROOT, "extensions", "subagent", "mirror.ts");
const CONTROL_BYTES = /[\u0000-\u001f\u007f-\u009f]/;
const { formatProgramStatus } = await load(
  path.join("extensions", "subagent", "program-status.ts"),
);

const START = {
  instanceId: "inst-1",
  runId: "bg-1",
  mode: "single",
  agents: ["builder"],
  cwd: "/work",
  startedAt: 1_000,
};
const line = (value) => JSON.stringify(value);
const logText = (...records) => `${records.map(line).join("\n")}\n`;

describe("mirror parseProgressLog", () => {
  it("parses a start-only log as running with the initial activity", () => {
    const parsed = parseProgressLog(logText(START));
    assert.equal(parsed.runId, "bg-1");
    assert.equal(parsed.mode, "single");
    assert.deepEqual(parsed.agents, ["builder"]);
    assert.equal(parsed.cwd, "/work");
    assert.equal(parsed.startedAt, 1_000);
    assert.equal(parsed.state, "running");
    assert.equal(parsed.currentActivity, "writing response");
    assert.deepEqual(parsed.entries, [{ kind: "state", text: "started" }]);
    assert.equal("finishedAt" in parsed, false);
  });

  it("keeps the start-line instanceId and parses legacy start lines without one", () => {
    const current = parseProgressLog(logText(START));
    assert.equal(current.instanceId, "inst-1");

    const legacyStart = {
      runId: "bg-legacy",
      mode: "single",
      agents: ["builder"],
      cwd: "/work",
      startedAt: 1_000,
    };
    const legacy = parseProgressLog(
      logText(
        legacyStart,
        { type: "assistant_text", text: "legacy event", timestamp: 1_100 },
        { state: "completed", finishedAt: 1_200 },
      ),
    );
    assert.ok(legacy, "legacy start line without instanceId must still parse");
    assert.equal(legacy.runId, "bg-legacy");
    assert.equal("instanceId" in legacy, false);
    assert.equal(legacy.state, "completed");
    assert.deepEqual(legacy.entries.map((entry) => entry.text), ["started", "legacy event", "completed"]);
  });

  it("parses a partial log while running and ignores malformed, incomplete and invalid lines", () => {
    const content = [
      line(START),
      line({ type: "tool_start", tool: "bash", summary: "bash: sleep 1", timestamp: 1_100 }),
      "{broken json",
      "[]",
      "null",
      line({ type: "tool_end", tool: "read", ok: "yes", text: "invalid ok" }),
      line({ type: "tool_end", tool: "read", ok: true, text: "a.ts", timestamp: 1_200 }),
      line({ type: "assistant_text", text: "hello", timestamp: 1_300 }),
      line({ type: "unknown_event", foo: "bar" }),
      '{"type":"assistant_text","text":"unfinished',
    ].join("\n");

    const parsed = parseProgressLog(content);
    assert.equal(parsed.state, "running");
    assert.equal(parsed.currentActivity, "writing response");
    assert.deepEqual(
      parsed.entries.map((entry) => entry.text),
      ["started", "bash: sleep 1", "read ok: a.ts", "hello"],
    );
    assert.equal("finishedAt" in parsed, false);
  });

  it("preserves tool_end durationMs only when it is finite", () => {
    const withDuration = parseProgressLog(
      logText(
        START,
        { type: "tool_start", tool: "bash", summary: "bash: sleep 1" },
        { type: "tool_end", tool: "bash", ok: true, durationMs: 1_234, text: "out" },
      ),
    );
    assert.deepEqual(withDuration.entries.at(-1), {
      kind: "tool_end",
      text: "bash ok 1.2s: out",
    });

    const nonFinite = parseProgressLog(
      logText(
        START,
        { type: "tool_end", tool: "read", ok: false, durationMs: "100", text: "nope" },
      ),
    );
    assert.deepEqual(nonFinite.entries.at(-1), { kind: "tool_end", text: "read error: nope" });
  });

  it("parses the final line into a finished state with elapsed finish time and no activity", () => {
    for (const state of ["completed", "failed", "cancelled"]) {
      const parsed = parseProgressLog(
        logText(
          START,
          { type: "tool_start", tool: "bash", summary: "bash: sleep 1" },
          { state, finishedAt: 2_500 },
        ),
      );
      assert.equal(parsed.state, state);
      assert.equal(parsed.finishedAt, 2_500);
      assert.equal(parsed.currentActivity, undefined);
      assert.deepEqual(parsed.entries.at(-1), { kind: "state", text: state });
    }
  });

  it("omits finishedAt when the final line has no finite timestamp", () => {
    const parsed = parseProgressLog(logText(START, { state: "completed" }));
    assert.equal(parsed.state, "completed");
    assert.equal("finishedAt" in parsed, false);
  });

  it("handles CRLF line endings and ignores records before the start line", () => {
    const content = [
      line({ type: "assistant_text", text: "before start" }),
      line(START),
      line({ type: "assistant_text", text: "after start" }),
    ].join("\r\n");
    const parsed = parseProgressLog(content);
    assert.equal(parsed.runId, "bg-1");
    assert.deepEqual(parsed.entries.map((entry) => entry.text), ["started", "after start"]);
  });

  it("rejects empty content and starts missing required fields", () => {
    assert.equal(parseProgressLog(""), undefined);
    assert.equal(parseProgressLog("not json\n"), undefined);
    assert.equal(parseProgressLog("[]\n"), undefined);
    for (const badStart of [
      { mode: "single", agents: [], cwd: "/work", startedAt: 1 },
      { runId: "bg-1", agents: [], cwd: "/work", startedAt: 1 },
      { runId: "bg-1", mode: "single", agents: "builder", cwd: "/work", startedAt: 1 },
      { runId: "bg-1", mode: "single", agents: ["builder", 2], cwd: "/work", startedAt: 1 },
      { runId: "bg-1", mode: "single", agents: [], cwd: "/work", startedAt: "1" },
      { runId: "bg-1", mode: "single", agents: [], cwd: "/work", startedAt: Number.NaN },
    ]) {
      assert.equal(parseProgressLog(logText(badStart)), undefined, JSON.stringify(badStart));
    }
  });

  it("defaults a missing cwd to an empty string", () => {
    const parsed = parseProgressLog(logText({ ...START, cwd: undefined }));
    assert.equal(parsed.cwd, "");
  });
});

describe("mirror renderMirrorFrame", () => {
  it("renders a running frame with mode, state, elapsed and current activity", () => {
    const parsed = parseProgressLog(
      logText(
        { ...START, mode: "parallel", agents: ["alpha", "beta"] },
        { type: "assistant_text", text: "working on it" },
        { type: "tool_start", tool: "bash", summary: "bash: sleep 1" },
      ),
    );
    const lines = renderMirrorFrame({ log: parsed, now: 5_000, width: 100 });
    assert.equal(
      lines[0],
      "bg-1 | parallel | alpha, beta | running | 4s | bash: sleep 1",
    );
    assert.equal(lines.includes("working on it"), true);
  });

  it("renders a finished frame with elapsed from finishedAt and no activity", () => {
    const parsed = parseProgressLog(
      logText(
        START,
        { type: "tool_start", tool: "bash", summary: "bash: sleep 1" },
        { state: "completed", finishedAt: 7_000 },
      ),
    );
    const lines = renderMirrorFrame({ log: parsed, now: 999_000, width: 100 });
    assert.equal(lines[0], "bg-1 | single | builder | completed | 6s");
    assert.equal(lines.at(-1), "completed");
  });

  it("fits the tail to the given width and height", () => {
    const records = [START];
    for (let i = 1; i <= 5; i++) {
      records.push({ type: "assistant_text", text: `message ${i}` });
    }
    const parsed = parseProgressLog(logText(...records));
    const lines = renderMirrorFrame({ log: parsed, now: 2_000, width: 60, height: 3 });
    assert.equal(lines.length, 3);
    assert.ok(lines.every((line) => line.length <= 60));
    assert.match(lines[0], /^bg-1 \| single \| builder \| running \| 1s/);
    assert.equal(lines.includes("message 4"), true);
    assert.equal(lines.includes("message 5"), true);
    assert.equal(lines.includes("message 1"), false);
  });
});

describe("mirror frame sanitisation", () => {
  it("sanitises ESC, BEL, OSC 7501 and C1 controls from parsed log entries", () => {
    const parsed = parseProgressLog(
      logText(
        START,
        { type: "assistant_text", text: "safe \x1b[31mred\x07 line" },
        {
          type: "tool_start",
          tool: "bash",
          summary: "bash: \x1b]7501;state=working\x1b\\ echo\u009b",
        },
      ),
    );
    const lines = renderMirrorFrame({ log: parsed, now: 2_000, width: 160 });
    for (const line of lines) {
      assert.equal(CONTROL_BYTES.test(line), false, `${JSON.stringify(line)} contains a control byte`);
    }
    assert.equal(lines.some((line) => line.includes("safe")), true);
  });

  it("sanitises raw control bytes even when entries and header fields are injected directly", () => {
    const maliciousLog = {
      runId: "bg-\x1b[2J",
      mode: "single\x07",
      agents: ["builder\u009b"],
      cwd: "/work",
      startedAt: 1_000,
      state: "running",
      entries: [
        { kind: "assistant", text: "hi \x1b]7501;state=working\x1b\\ there" },
        { kind: "tool_start", text: "\x1b[31mred\x07\u0085" },
      ],
      currentActivity: "bash: \x1b[31mecho\x07",
    };
    const lines = renderMirrorFrame({ log: maliciousLog, now: 2_000, width: 200 });
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.equal(CONTROL_BYTES.test(line), false, `${JSON.stringify(line)} contains a control byte`);
    }
    const joined = lines.join("\n");
    assert.equal(joined.includes("\x1b"), false);
    assert.equal(joined.includes("\x07"), false);
    assert.equal(joined.includes("\u009b"), false);
    assert.equal(joined.includes("hi"), true);
    assert.equal(joined.includes("there"), true);
  });
});

describe("mirror timeout helpers", () => {
  const HOUR = 60 * 60 * 1_000;

  it("defaults to a 2h maximum lifetime and 60m stall timeout with documented env names", () => {
    assert.equal(MIRROR_MAX_MS_ENV, "SUBAGENTS_MIRROR_MAX_MS");
    assert.equal(MIRROR_STALL_MS_ENV, "SUBAGENTS_MIRROR_STALL_MS");
    assert.equal(DEFAULT_MIRROR_MAX_MS, 2 * HOUR);
    assert.equal(DEFAULT_MIRROR_STALL_MS, HOUR);
    assert.deepEqual(resolveMirrorTimeouts({}), { maxMs: 2 * HOUR, stallMs: HOUR });
  });

  it("applies positive overrides and falls back to defaults on invalid values", () => {
    assert.deepEqual(
      resolveMirrorTimeouts({
        SUBAGENTS_MIRROR_MAX_MS: "1234",
        SUBAGENTS_MIRROR_STALL_MS: "5678",
      }),
      { maxMs: 1234, stallMs: 5678 },
    );
    for (const value of ["0", "-5", "abc", "", "   ", "Infinity", "NaN"]) {
      assert.deepEqual(
        resolveMirrorTimeouts({
          SUBAGENTS_MIRROR_MAX_MS: value,
          SUBAGENTS_MIRROR_STALL_MS: value,
        }),
        { maxMs: DEFAULT_MIRROR_MAX_MS, stallMs: DEFAULT_MIRROR_STALL_MS },
        JSON.stringify(value),
      );
    }
  });

  it("reports max-lifetime and stall timeouts at their exact deadlines", () => {
    assert.equal(
      mirrorTimeoutReason({ now: 999, startedAt: 0, lastGrowthAt: 500, maxMs: 1_000, stallMs: 600 }),
      undefined,
    );
    assert.equal(
      mirrorTimeoutReason({ now: 1_000, startedAt: 0, lastGrowthAt: 500, maxMs: 1_000, stallMs: 600 }),
      "max-lifetime",
    );
    assert.equal(
      mirrorTimeoutReason({ now: 1_099, startedAt: 1_000, lastGrowthAt: 500, maxMs: 5_000, stallMs: 600 }),
      undefined,
    );
    assert.equal(
      mirrorTimeoutReason({ now: 1_100, startedAt: 1_000, lastGrowthAt: 500, maxMs: 5_000, stallMs: 600 }),
      "stall",
    );
    assert.equal(
      mirrorTimeoutReason({ now: 5_000, startedAt: 0, lastGrowthAt: 4_900, maxMs: 10_000, stallMs: 600 }),
      undefined,
      "log growth resets the stall deadline",
    );
  });

  it("gives max-lifetime precedence when both deadlines are reached", () => {
    assert.equal(
      mirrorTimeoutReason({ now: 5_000, startedAt: 0, lastGrowthAt: 0, maxMs: 1_000, stallMs: 1_000 }),
      "max-lifetime",
    );
  });
});

describe("mirror instanceId and runId validation", () => {
  const LOG_DIR = "/tmp/pi-subagents";
  const runMirror = (args, env = {}) =>
    spawnSync(process.execPath, ["--experimental-strip-types", MIRROR_FILE, ...args], {
      encoding: "utf8",
      timeout: 5_000,
      env: {
        ...process.env,
        SUBAGENTS_MIRROR_MAX_MS: "1",
        SUBAGENTS_MIRROR_STALL_MS: "3600000",
        ...env,
      },
    });

  const withLogFile = (fileName, records, fn) => {
    let dirExisted = true;
    try {
      fs.statSync(LOG_DIR);
    } catch {
      dirExisted = false;
    }
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const logFile = path.join(LOG_DIR, fileName);
    fs.writeFileSync(
      logFile,
      `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
      "utf8",
    );
    try {
      fn(logFile);
    } finally {
      fs.rmSync(logFile, { force: true });
      if (!dirExisted) {
        try {
          fs.rmdirSync(LOG_DIR);
        } catch {
          // Another test or process may have recreated files in the directory.
        }
      }
    }
  };
  const withTempLog = (instanceId, runId, records, fn) =>
    withLogFile(`${instanceId}-${runId}.jsonl`, records, fn);
  const uniqueId = (prefix) =>
    `${prefix}-${process.pid.toString(36)}-${randomBytes(4).toString("hex")}`;

  it("rejects traversal, path separators and invalid characters in instanceId", () => {
    for (const bad of ["../x", "a/b", "bad id", "inst.1", "inst;rm"]) {
      const result = runMirror([bad, "bg-1"]);
      assert.notEqual(result.status, 0, `${JSON.stringify(bad)} instanceId must fail`);
      assert.match(result.stderr, /invalid instanceId/);
      assert.match(result.stderr, /usage: mirror\.ts <instanceId> <runId>/);
    }
  });

  it("rejects traversal, path separators and invalid characters in runId", () => {
    for (const bad of ["../x", "a/b", "bad id", "run.1", "run;rm"]) {
      const result = runMirror(["inst-1", bad]);
      assert.notEqual(result.status, 0, `${JSON.stringify(bad)} runId must fail`);
      assert.match(result.stderr, /invalid runId/);
      assert.match(result.stderr, /usage: mirror\.ts <instanceId> <runId>/);
    }
  });

  it("rejects missing or empty instanceId and runId with usage", () => {
    for (const args of [[], ["inst-1"], ["", "bg-1"], ["inst-1", ""], [""]]) {
      const result = runMirror(args);
      assert.notEqual(result.status, 0, `${JSON.stringify(args)} must fail`);
      assert.match(result.stderr, /usage: mirror\.ts <instanceId> <runId>/);
    }
  });

  it("accepts a valid instanceId and runId pair and uses the instance-scoped path", () => {
    const result = runMirror(["inst-1", "bg-1"]);
    assert.notEqual(result.status, null, "mirror should exit within the timeout");
    assert.doesNotMatch(result.stderr, /invalid (instanceId|runId)/);
    assert.match(`${result.stdout}\n${result.stderr}`, /\/tmp\/pi-subagents\/inst-1-bg-1\.jsonl/);
  });

  it("refuses a foreign log whose start line has a different runId", () => {
    const instanceId = `mirror-test-${process.pid.toString(36)}-${randomBytes(4).toString("hex")}`;
    withTempLog(
      instanceId,
      "bg-target",
      [
        {
          instanceId,
          runId: "bg-foreign",
          mode: "single",
          agents: ["builder"],
          cwd: "/work",
          startedAt: 1_000,
        },
      ],
      () => {
        const result = runMirror([instanceId, "bg-target"], {
          SUBAGENTS_MIRROR_MAX_MS: "10000",
          SUBAGENTS_MIRROR_STALL_MS: "3600000",
        });
        assert.notEqual(result.status, null, "mirror should exit promptly on a foreign log");
        assert.notEqual(result.status, 0, "foreign log must produce a non-zero exit");
        const output = `${result.stdout}\n${result.stderr}`;
        assert.match(output, /Mirror failed/);
        assert.match(output, /progress log belongs to run bg-foreign/);
        assert.match(output, /not bg-target/);
      },
    );
  });

  it("refuses a log whose start line has a different instanceId even when the runId matches", () => {
    const instanceId = uniqueId("mirror-mine");
    const foreignInstance = uniqueId("mirror-foreign");
    withTempLog(
      instanceId,
      "bg-target",
      [
        {
          instanceId: foreignInstance,
          runId: "bg-target",
          mode: "single",
          agents: ["builder"],
          cwd: "/work",
          startedAt: 1_000,
        },
      ],
      () => {
        const result = runMirror([instanceId, "bg-target"], {
          SUBAGENTS_MIRROR_MAX_MS: "10000",
          SUBAGENTS_MIRROR_STALL_MS: "3600000",
        });
        assert.notEqual(result.status, null, "mirror should exit promptly on a foreign log");
        assert.notEqual(result.status, 0, "foreign instance log must produce a non-zero exit");
        const output = `${result.stdout}\n${result.stderr}`;
        assert.match(output, /Mirror failed/);
        assert.equal(output.includes("progress log belongs to instance"), true, output);
        assert.equal(output.includes(foreignInstance), true, output);
        assert.equal(output.includes(`not ${instanceId}`), true, output);
      },
    );
  });

  it("accepts a log whose instanceId and runId both match", () => {
    const instanceId = uniqueId("mirror-match");
    const runId = "bg-target";
    withTempLog(
      instanceId,
      runId,
      [
        {
          instanceId,
          runId,
          mode: "single",
          agents: ["builder"],
          cwd: "/work",
          startedAt: 1_000,
        },
        { type: "assistant_text", text: "MATCHED-LOG-CONTENT", timestamp: 1_100 },
        { state: "completed", finishedAt: 1_200 },
      ],
      () => {
        const result = runMirror([instanceId, runId], {
          SUBAGENTS_MIRROR_MAX_MS: "10000",
          SUBAGENTS_MIRROR_STALL_MS: "3600000",
        });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        const output = `${result.stdout}\n${result.stderr}`;
        assert.equal(output.includes("MATCHED-LOG-CONTENT"), true, output);
        assert.equal(output.includes("Mirror failed"), false, output);
      },
    );
  });

  it("accepts a legacy log without instanceId when the runId matches", () => {
    const instanceId = uniqueId("mirror-legacy");
    const runId = "bg-target";
    withTempLog(
      instanceId,
      runId,
      [
        {
          runId,
          mode: "single",
          agents: ["builder"],
          cwd: "/work",
          startedAt: 1_000,
        },
        { type: "assistant_text", text: "LEGACY-LOG-CONTENT", timestamp: 1_100 },
        { state: "completed", finishedAt: 1_200 },
      ],
      () => {
        const result = runMirror([instanceId, runId], {
          SUBAGENTS_MIRROR_MAX_MS: "10000",
          SUBAGENTS_MIRROR_STALL_MS: "3600000",
        });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        const output = `${result.stdout}\n${result.stderr}`;
        assert.equal(output.includes("LEGACY-LOG-CONTENT"), true, output);
        assert.equal(output.includes("Mirror failed"), false, output);
      },
    );
  });

  it("does not read a legacy shared-path log for the same runId and fails on its own missing log", () => {
    const instanceId = uniqueId("mirror-scoped");
    const runId = uniqueId("bg-legacy");
    withLogFile(
      `${runId}.jsonl`,
      [
        {
          runId,
          mode: "single",
          agents: ["builder"],
          cwd: "/work",
          startedAt: 1_000,
        },
        { type: "assistant_text", text: "SECRET-FROM-LEGACY-SHARED-PATH", timestamp: 1_100 },
        { state: "completed", finishedAt: 1_200 },
      ],
      () => {
        const result = runMirror([instanceId, runId], {
          SUBAGENTS_MIRROR_MAX_MS: "500",
          SUBAGENTS_MIRROR_STALL_MS: "3600000",
        });
        assert.notEqual(result.status, null, "mirror should exit within the timeout");
        assert.notEqual(result.status, 0, "mirror must not accept the legacy shared log");
        const output = `${result.stdout}\n${result.stderr}`;
        assert.equal(
          output.includes("SECRET-FROM-LEGACY-SHARED-PATH"),
          false,
          "mirror must not render a legacy shared-path log",
        );
        assert.equal(output.includes(`${instanceId}-${runId}.jsonl`), true, output);
        assert.equal(output.includes(`/tmp/pi-subagents/${runId}.jsonl`), false, output);
      },
    );
  });

  it("does not read another instance's log with the same runId", () => {
    const otherInstance = uniqueId("mirror-other");
    const instanceId = uniqueId("mirror-mine");
    withTempLog(
      otherInstance,
      "bg-1",
      [
        {
          instanceId: otherInstance,
          runId: "bg-1",
          mode: "single",
          agents: ["builder"],
          cwd: "/work",
          startedAt: 1_000,
        },
        { type: "assistant_text", text: "SECRET-FROM-OTHER-INSTANCE", timestamp: 1_100 },
        { state: "completed", finishedAt: 1_200 },
      ],
      () => {
        const result = runMirror([instanceId, "bg-1"], {
          SUBAGENTS_MIRROR_MAX_MS: "500",
          SUBAGENTS_MIRROR_STALL_MS: "3600000",
        });
        assert.notEqual(result.status, null, "mirror should exit within the timeout");
        assert.notEqual(result.status, 0, "mirror must not fall back to the other instance");
        const output = `${result.stdout}\n${result.stderr}`;
        assert.equal(
          output.includes("SECRET-FROM-OTHER-INSTANCE"),
          false,
          "mirror must not render another instance's log",
        );
        assert.match(output, /mirror-mine-/);
      },
    );
    assert.match(otherInstance, /^[A-Za-z0-9_-]+$/);
  });
});

describe("mirror OSC 7501 sequences for pi-subagent", () => {
  const OSC = "\x1b]7501;";
  const ST = "\x1b\\";

  it("formats working with app=pi-subagent and a base64 message", () => {
    const sequence = formatProgramStatus({
      state: "working",
      app: "pi-subagent",
      message: "bg-3 builder",
    });
    assert.equal(
      sequence,
      `${OSC}state=working:app=pi-subagent:msg=${Buffer.from("bg-3 builder", "utf8").toString("base64")}${ST}`,
    );
  });

  it("formats done with app=pi-subagent and no message", () => {
    assert.equal(
      formatProgramStatus({ state: "done", app: "pi-subagent" }),
      `${OSC}state=done:app=pi-subagent${ST}`,
    );
  });
});
