// Tests for extensions/subagent/background-progress-log.ts.
//
// A module hook redirects node:fs/fs for background-progress-log.ts and its
// sibling background-progress-path.ts into a per-test temp directory, so nothing
// here reads, writes or cleans real /tmp/pi-subagents logs. The real path helper
// is still exercised against the production prefix.

import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(
  path.join("extensions", "subagent", "background-progress-log.ts"),
);

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-progress-log-test-"));
globalThis.__progressLogTest = {
  dir: tempDir,
  failWrites: false,
  failMkdir: false,
  failRewrite: false,
  failRename: false,
  failUnlink: false,
  raceRenameAfterOpen: null,
  appends: [],
  writeFiles: [],
  renames: [],
};

const STUB_FS = String.raw`
import * as real from "node:fs";
import * as path from "node:path";
const ROOT = "/tmp/pi-subagents";

function mapPath(value) {
  if (typeof value !== "string") return value;
  if (value === ROOT) return globalThis.__progressLogTest.dir;
  if (value.startsWith(ROOT + "/")) {
    return path.join(globalThis.__progressLogTest.dir, value.slice(ROOT.length + 1));
  }
  return value;
}

export function mkdirSync(target, options) {
  if (globalThis.__progressLogTest.failMkdir) throw new Error("mkdir denied");
  return real.mkdirSync(mapPath(target), options);
}

export function appendFileSync(target, data, encoding) {
  if (globalThis.__progressLogTest.failWrites) throw new Error("disk full");
  globalThis.__progressLogTest.appends.push({ path: target, data: String(data) });
  return real.appendFileSync(mapPath(target), data, encoding);
}

export function writeFileSync(target, data, options) {
  if (globalThis.__progressLogTest.failRewrite) throw new Error("rewrite denied");
  globalThis.__progressLogTest.writeFiles.push({ path: target, data: String(data) });
  return real.writeFileSync(mapPath(target), data, options);
}

export function renameSync(oldPath, newPath) {
  if (globalThis.__progressLogTest.failRename) throw new Error("rename denied");
  globalThis.__progressLogTest.renames.push({ from: oldPath, to: newPath });
  return real.renameSync(mapPath(oldPath), mapPath(newPath));
}

export function openSync(target, flags, mode) {
  const mapped = mapPath(target);
  const fd = real.openSync(mapped, flags, mode);
  const race = globalThis.__progressLogTest.raceRenameAfterOpen;
  if (race && mapped === mapPath(race.target)) {
    globalThis.__progressLogTest.raceRenameAfterOpen = null;
    real.renameSync(mapPath(race.replacement), mapped);
  }
  return fd;
}

export function readSync(fd, buffer, offset, length, position) {
  return real.readSync(fd, buffer, offset, length, position);
}

export function fstatSync(fd, options) {
  return real.fstatSync(fd, options);
}

export function closeSync(fd) {
  return real.closeSync(fd);
}

export function readdirSync(target, options) {
  return real.readdirSync(mapPath(target), options);
}

export function statSync(target, options) {
  return real.statSync(mapPath(target), options);
}

export function unlinkSync(target) {
  if (globalThis.__progressLogTest.failUnlink) throw new Error("unlink denied");
  return real.unlinkSync(mapPath(target));
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier === "node:fs" || specifier === "fs") &&
      typeof context.parentURL === "string" &&
      (context.parentURL.endsWith("/background-progress-log.ts") ||
        context.parentURL.endsWith("/background-progress-path.ts"))
    ) {
      return { url: "stub:progress-log-fs", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:progress-log-fs") {
      return { format: "module", source: STUB_FS, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const {
  PROGRESS_LOG_DIR,
  MAX_PROGRESS_LOG_LINES,
  PROGRESS_LOG_KEEP_LINES,
  progressLogPath,
  createProgressLog,
  createIncrementalProgressLogReader,
  cleanupOldProgressLogs,
} = await import(pathToFileURL(path.join(AGENT_ROOT, "extensions", "subagent", "background-progress-log.ts")).href);

const state = globalThis.__progressLogTest;
const INSTANCE = "inst-1";
const fileFor = (runId, instanceId = INSTANCE) =>
  path.join(tempDir, `${instanceId}-${runId}.jsonl`);
const readJsonLines = (runId, instanceId = INSTANCE) =>
  fs
    .readFileSync(fileFor(runId, instanceId), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));

beforeEach(() => {
  state.failWrites = false;
  state.failMkdir = false;
  state.failRewrite = false;
  state.failRename = false;
  state.failUnlink = false;
  state.raceRenameAfterOpen = null;
  state.appends.length = 0;
  state.writeFiles.length = 0;
  state.renames.length = 0;
});

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("progress log path helper", () => {
  it("places logs under /tmp/pi-subagents/<instanceId>-<runId>.jsonl", () => {
    assert.equal(PROGRESS_LOG_DIR, "/tmp/pi-subagents");
    assert.equal(progressLogPath("inst-a", "bg-7"), "/tmp/pi-subagents/inst-a-bg-7.jsonl");
    assert.equal(progressLogPath("inst_b", "custom_run"), "/tmp/pi-subagents/inst_b-custom_run.jsonl");
    assert.equal(fileFor("bg-7").endsWith(`${INSTANCE}-bg-7.jsonl`), true);
  });

  it("rejects traversal, separators and invalid characters in either id", () => {
    for (const bad of ["../x", "a/b", "a\\b", "bad id", "inst.1", "inst;rm", "", "üñï"]) {
      assert.throws(() => progressLogPath(bad, "bg-1"), /Invalid instanceId/, JSON.stringify(bad));
      assert.throws(() => progressLogPath("inst-1", bad), /Invalid runId/, JSON.stringify(bad));
    }
  });

  it("rejects non-string ids instead of coercing them into filenames", () => {
    for (const bad of [undefined, null, 123]) {
      assert.throws(() => progressLogPath(bad, "bg-1"), /Invalid instanceId/, String(bad));
      assert.throws(() => progressLogPath("inst-1", bad), /Invalid runId/, String(bad));
    }
  });

  it("accepts normal ids made of letters, digits, underscores and hyphens", () => {
    assert.equal(progressLogPath("Inst_1-A", "BG_007-x"), "/tmp/pi-subagents/Inst_1-A-BG_007-x.jsonl");
  });

  it("gives two instances with the same runId distinct paths and is stable per instance", () => {
    const a = progressLogPath("inst-a", "bg-1");
    const b = progressLogPath("inst-b", "bg-1");
    assert.notEqual(a, b);
    assert.equal(a, "/tmp/pi-subagents/inst-a-bg-1.jsonl");
    assert.equal(b, "/tmp/pi-subagents/inst-b-bg-1.jsonl");
    assert.equal(progressLogPath("inst-a", "bg-1"), a);
  });
});

describe("JSONL progress log writer", () => {
  it("writes the start, event and finish line shapes in order", () => {
    const warns = [];
    const start = {
      instanceId: INSTANCE,
      runId: "bg-shape",
      mode: "parallel",
      agents: ["alpha", "beta"],
      cwd: "/work",
      startedAt: 1_000,
    };
    const log = createProgressLog(start, (message) => warns.push(message));
    assert.equal(log.path, progressLogPath(INSTANCE, "bg-shape"));

    log.appendEvent({ type: "tool_start", tool: "bash", summary: "bash: sleep 1" }, 1_100);
    log.appendEvent(
      { type: "tool_end", tool: "bash", ok: true, durationMs: 1_200, text: "out" },
      1_200,
    );
    log.appendEvent({ type: "assistant_text", text: "hello" }, 1_300);
    log.finish("completed", 2_000);

    assert.deepEqual(warns, []);
    const lines = readJsonLines("bg-shape");
    assert.equal(lines.length, 5);
    assert.deepEqual(lines[0], start);
    assert.deepEqual(lines[1], {
      type: "tool_start",
      tool: "bash",
      summary: "bash: sleep 1",
      timestamp: 1_100,
    });
    assert.deepEqual(lines[2], {
      type: "tool_end",
      tool: "bash",
      ok: true,
      durationMs: 1_200,
      text: "out",
      timestamp: 1_200,
    });
    assert.deepEqual(lines[3], { type: "assistant_text", text: "hello", timestamp: 1_300 });
    assert.deepEqual(lines[4], { state: "completed", finishedAt: 2_000 });
  });

  it("serializes many appends in call order with a trailing newline per line", () => {
    const log = createProgressLog(
      {
        instanceId: INSTANCE,
        runId: "bg-many",
        mode: "single",
        agents: ["scout"],
        cwd: "/work",
        startedAt: 1,
      },
      () => assert.fail("unexpected warning"),
    );
    for (let i = 0; i < 50; i++) {
      log.appendEvent({ type: "assistant_text", text: `m${i}` }, i);
    }
    log.finish("failed", 99);

    const raw = fs.readFileSync(fileFor("bg-many"), "utf8");
    assert.equal(raw.endsWith("\n"), true);
    const lines = raw.trimEnd().split("\n");
    assert.equal(lines.length, 52);
    const events = lines.slice(1, 51).map((line) => JSON.parse(line));
    assert.deepEqual(events.map((event) => event.text), Array.from({ length: 50 }, (_, i) => `m${i}`));
    assert.deepEqual(events.map((event) => event.timestamp), Array.from({ length: 50 }, (_, i) => i));
    assert.deepEqual(JSON.parse(lines[51]), { state: "failed", finishedAt: 99 });
    assert.equal(state.appends.length, 52);
    assert.equal(state.appends.every((entry) => entry.path === `/tmp/pi-subagents/${INSTANCE}-bg-many.jsonl`), true);
  });

  it("appends instead of overwriting when a log for the same run is created again", () => {
    const start = {
      instanceId: INSTANCE,
      runId: "bg-append",
      mode: "single",
      agents: ["scout"],
      cwd: "/work",
      startedAt: 1,
    };
    createProgressLog(start, () => assert.fail("unexpected warning"));
    createProgressLog(start, () => assert.fail("unexpected warning"));
    const lines = readJsonLines("bg-append");
    assert.equal(lines.length, 2);
    assert.deepEqual(lines[0], start);
    assert.deepEqual(lines[1], start);
  });

  it("writes the start line with the instanceId and scopes the path by instance", () => {
    const start = {
      instanceId: "inst-reg",
      runId: "bg-reg",
      mode: "single",
      agents: ["scout"],
      cwd: "/work",
      startedAt: 42,
    };
    const log = createProgressLog(start, (message) => assert.fail(`unexpected warning: ${message}`));
    assert.equal(log.path, progressLogPath("inst-reg", "bg-reg"));
    const lines = readJsonLines("bg-reg", "inst-reg");
    assert.equal(lines.length, 1);
    assert.equal(lines[0].instanceId, "inst-reg");
    assert.deepEqual(lines[0], start);
    assert.equal(fs.existsSync(fileFor("bg-reg", "inst-reg")), true);
  });
});

describe("bounded progress log rewrites", () => {
  it("rewrites past the line cap keeping the start line and newest entries in order", () => {
    const warns = [];
    const runId = "bg-bounded";
    const start = {
      instanceId: INSTANCE,
      runId,
      mode: "single",
      agents: ["scout"],
      cwd: "/work",
      startedAt: 1,
    };
    const log = createProgressLog(start, (message) => warns.push(message));
    for (let i = 0; i < MAX_PROGRESS_LOG_LINES - 1; i++) {
      log.appendEvent({ type: "assistant_text", text: `m${i}` }, i);
    }
    assert.equal(readJsonLines(runId).length, MAX_PROGRESS_LOG_LINES);
    assert.equal(state.writeFiles.length, 0, "no rewrite at exactly the cap");

    log.appendEvent(
      { type: "assistant_text", text: `m${MAX_PROGRESS_LOG_LINES - 1}` },
      MAX_PROGRESS_LOG_LINES - 1,
    );
    assert.equal(warns.length, 0);
    const lines = readJsonLines(runId);
    assert.equal(lines.length, 1 + PROGRESS_LOG_KEEP_LINES);
    assert.deepEqual(lines[0], start);
    const expected = Array.from(
      { length: PROGRESS_LOG_KEEP_LINES },
      (_, i) => `m${MAX_PROGRESS_LOG_LINES - PROGRESS_LOG_KEEP_LINES + i}`,
    );
    assert.deepEqual(lines.slice(1).map((line) => line.text), expected);
    assert.equal(state.writeFiles.length, 1);
    assert.equal(state.renames.length, 1);
    assert.equal(state.renames[0].from, `${progressLogPath(INSTANCE, runId)}.${process.pid}.tmp`);
    assert.equal(state.renames[0].to, progressLogPath(INSTANCE, runId));
    assert.deepEqual(
      fs.readdirSync(tempDir).filter((name) => name.startsWith(`${INSTANCE}-${runId}.jsonl`)),
      [`${INSTANCE}-${runId}.jsonl`],
      "the temporary file is gone after the atomic rename",
    );

    log.appendEvent({ type: "assistant_text", text: "next" }, 2_000);
    const after = readJsonLines(runId);
    assert.equal(after.length, 2 + PROGRESS_LOG_KEEP_LINES);
    assert.deepEqual(after[0], start);
    assert.deepEqual(after.slice(1, -1).map((line) => line.text), expected);
    assert.equal(after.at(-1).text, "next");
  });

  it("warns once, disables only rewrites, and keeps appends and finish working when the temp write fails", () => {
    const warns = [];
    const runId = "bg-rewrite-fail";
    const start = {
      instanceId: INSTANCE,
      runId,
      mode: "single",
      agents: ["scout"],
      cwd: "/work",
      startedAt: 1,
    };
    const log = createProgressLog(start, (message) => warns.push(message));
    for (let i = 0; i < MAX_PROGRESS_LOG_LINES - 1; i++) {
      log.appendEvent({ type: "assistant_text", text: `m${i}` }, i);
    }
    assert.equal(readJsonLines(runId).length, MAX_PROGRESS_LOG_LINES);

    state.failRewrite = true;
    log.appendEvent({ type: "assistant_text", text: "trigger" }, 999);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /Background run bg-rewrite-fail: progress log rewrite failed/);
    assert.match(warns[0], /rewrite denied/);
    assert.match(warns[0], /continuing without log compaction/);
    const afterFailure = readJsonLines(runId);
    assert.equal(afterFailure.length, MAX_PROGRESS_LOG_LINES + 1);
    assert.deepEqual(afterFailure[0], start);
    assert.equal(afterFailure.at(-1).text, "trigger");

    const appendsAfterFailure = state.appends.length;
    state.failRewrite = false;
    log.appendEvent({ type: "assistant_text", text: "after failure" }, 1_000);
    log.finish("completed", 1_001);
    assert.equal(warns.length, 1, "a failed rewrite must warn only once");
    assert.equal(state.writeFiles.length, 0, "no further rewrite attempts after failure");
    assert.equal(state.renames.length, 0, "no rename attempts after failure");
    assert.equal(
      state.appends.length,
      appendsAfterFailure + 2,
      "normal appends and the finish line are still written",
    );
    const finished = readJsonLines(runId);
    assert.equal(finished.length, MAX_PROGRESS_LOG_LINES + 3);
    assert.deepEqual(finished[0], start);
    assert.equal(finished.at(-2).text, "after failure");
    assert.deepEqual(finished.at(-1), { state: "completed", finishedAt: 1_001 });
  });

  it("unlinks the temp file, warns once, and keeps appends and finish working when the atomic rename fails", () => {
    const warns = [];
    const runId = "bg-rename-fail";
    const start = {
      instanceId: INSTANCE,
      runId,
      mode: "single",
      agents: ["scout"],
      cwd: "/work",
      startedAt: 1,
    };
    const log = createProgressLog(start, (message) => warns.push(message));
    for (let i = 0; i < MAX_PROGRESS_LOG_LINES - 1; i++) {
      log.appendEvent({ type: "assistant_text", text: `m${i}` }, i);
    }

    state.failRename = true;
    log.appendEvent({ type: "assistant_text", text: "trigger" }, 999);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /Background run bg-rename-fail: progress log rewrite failed/);
    assert.match(warns[0], /rename denied/);
    assert.match(warns[0], /continuing without log compaction/);
    assert.deepEqual(
      fs.readdirSync(tempDir).filter((name) => name.startsWith(`${INSTANCE}-${runId}.jsonl`)),
      [`${INSTANCE}-${runId}.jsonl`],
      "the temporary rewrite file is removed after the rename failure",
    );
    const afterFailure = readJsonLines(runId);
    assert.equal(afterFailure.length, MAX_PROGRESS_LOG_LINES + 1);
    assert.deepEqual(afterFailure[0], start);
    assert.equal(afterFailure.at(-1).text, "trigger");

    state.failRename = false;
    log.appendEvent({ type: "assistant_text", text: "after failure" }, 1_000);
    assert.equal(warns.length, 1, "the rename failure warns only once");
    const afterAppend = readJsonLines(runId);
    assert.equal(afterAppend.length, MAX_PROGRESS_LOG_LINES + 2);
    assert.deepEqual(afterAppend[0], start);
    assert.equal(afterAppend.at(-1).text, "after failure");

    log.finish("completed", 1_001);
    assert.equal(warns.length, 1, "appends and finish do not warn again");
    const finished = readJsonLines(runId);
    assert.equal(finished.length, MAX_PROGRESS_LOG_LINES + 3);
    assert.deepEqual(finished.at(-1), { state: "completed", finishedAt: 1_001 });
    assert.deepEqual(
      fs.readdirSync(tempDir).filter((name) => name.startsWith(`${INSTANCE}-${runId}.jsonl`)),
      [`${INSTANCE}-${runId}.jsonl`],
      "no temporary file remains after subsequent appends",
    );
  });

  it("still allows appends and warns once when temp cleanup after rename failure also fails", () => {
    const warns = [];
    const runId = "bg-rename-fail-unlink";
    const start = {
      instanceId: INSTANCE,
      runId,
      mode: "single",
      agents: ["scout"],
      cwd: "/work",
      startedAt: 1,
    };
    const log = createProgressLog(start, (message) => warns.push(message));
    for (let i = 0; i < MAX_PROGRESS_LOG_LINES - 1; i++) {
      log.appendEvent({ type: "assistant_text", text: `m${i}` }, i);
    }

    state.failRename = true;
    state.failUnlink = true;
    assert.doesNotThrow(() =>
      log.appendEvent({ type: "assistant_text", text: "trigger" }, 999),
    );
    assert.equal(warns.length, 1);
    assert.match(warns[0], /rewrite failed/);
    assert.match(warns[0], /rename denied/);

    state.failRename = false;
    state.failUnlink = false;
    log.appendEvent({ type: "assistant_text", text: "after failure" }, 1_000);
    log.finish("completed", 1_001);
    assert.equal(warns.length, 1, "a failed best-effort unlink does not warn again");
    const lines = readJsonLines(runId);
    assert.equal(lines.length, MAX_PROGRESS_LOG_LINES + 3);
    assert.equal(lines.at(-2).text, "after failure");
    assert.deepEqual(lines.at(-1), { state: "completed", finishedAt: 1_001 });
    fs.rmSync(path.join(tempDir, `${INSTANCE}-${runId}.jsonl.${process.pid}.tmp`), { force: true });
  });
});

describe("incremental progress log reader", () => {
  const startFor = (runId, overrides = {}) => ({
    instanceId: INSTANCE,
    runId,
    mode: "single",
    agents: ["builder"],
    cwd: "/work",
    startedAt: 1_000,
    ...overrides,
  });
  const writeLines = (runId, records) => {
    fs.writeFileSync(
      fileFor(runId),
      `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
      "utf8",
    );
  };
  const entryTexts = (read) => read.log.entries.map((entry) => entry.text);

  it("reports a missing file until it appears, then parses start and events", () => {
    const runId = "bg-reader-missing";
    const reader = createIncrementalProgressLogReader(progressLogPath(INSTANCE, runId));
    assert.deepEqual(reader.read(), { ok: true, missing: true, changed: false });

    fs.writeFileSync(fileFor(runId), `${JSON.stringify(startFor(runId))}\n`, "utf8");
    const appeared = reader.read();
    assert.equal(appeared.ok, true);
    assert.equal(appeared.missing, false);
    assert.equal(appeared.changed, true);
    assert.equal(appeared.log.runId, runId);
    assert.deepEqual(entryTexts(appeared), ["started"]);

    const unchanged = reader.read();
    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.log.runId, runId);
  });

  it("reports a deleted file as changed missing and restarts when it reappears", () => {
    const runId = "bg-reader-deleted";
    writeLines(runId, [
      startFor(runId, { agents: ["old"] }),
      { type: "assistant_text", text: "old entry", timestamp: 2 },
    ]);
    const reader = createIncrementalProgressLogReader(progressLogPath(INSTANCE, runId));
    const first = reader.read();
    assert.equal(first.missing, false);
    assert.deepEqual(entryTexts(first), ["started", "old entry"]);

    fs.unlinkSync(fileFor(runId));
    assert.deepEqual(reader.read(), { ok: true, missing: true, changed: true });
    assert.deepEqual(reader.read(), { ok: true, missing: true, changed: false });

    writeLines(runId, [
      startFor(runId, { agents: ["new"] }),
      { type: "assistant_text", text: "new entry", timestamp: 3 },
    ]);
    const reappeared = reader.read();
    assert.equal(reappeared.ok, true);
    assert.equal(reappeared.missing, false);
    assert.equal(reappeared.changed, true);
    assert.deepEqual(reappeared.log.agents, ["new"]);
    assert.deepEqual(entryTexts(reappeared), ["started", "new entry"]);
  });

  it("buffers a partial trailing line until it completes", () => {
    const runId = "bg-reader-partial";
    const startLine = JSON.stringify(startFor(runId));
    const eventLine = JSON.stringify({ type: "assistant_text", text: "hello", timestamp: 2 });
    fs.writeFileSync(fileFor(runId), `${startLine}\n${eventLine.slice(0, 14)}`, "utf8");
    const reader = createIncrementalProgressLogReader(progressLogPath(INSTANCE, runId));

    const first = reader.read();
    assert.equal(first.changed, true);
    assert.deepEqual(entryTexts(first), ["started"]);

    fs.appendFileSync(fileFor(runId), `${eventLine.slice(14)}\n`, "utf8");
    const second = reader.read();
    assert.equal(second.changed, true);
    assert.deepEqual(entryTexts(second), ["started", "hello"]);
  });

  it("emits new complete lines on growth and stays unchanged without growth", () => {
    const runId = "bg-reader-growth";
    writeLines(runId, [
      startFor(runId),
      { type: "assistant_text", text: "one", timestamp: 1 },
    ]);
    const reader = createIncrementalProgressLogReader(progressLogPath(INSTANCE, runId));
    const first = reader.read();
    assert.deepEqual(entryTexts(first), ["started", "one"]);

    fs.appendFileSync(
      fileFor(runId),
      `${JSON.stringify({ type: "assistant_text", text: "two", timestamp: 2 })}\n` +
        `${JSON.stringify({ type: "tool_start", tool: "bash", summary: "bash: echo hi", timestamp: 3 })}\n`,
      "utf8",
    );
    const second = reader.read();
    assert.equal(second.changed, true);
    assert.deepEqual(entryTexts(second), ["started", "one", "two", "bash: echo hi"]);

    const third = reader.read();
    assert.equal(third.changed, false);
    assert.deepEqual(entryTexts(third), ["started", "one", "two", "bash: echo hi"]);
  });

  it("restarts parsing when the log rotates to a new inode", () => {
    const runId = "bg-reader-rotate";
    writeLines(runId, [
      startFor(runId, { agents: ["old"] }),
      { type: "assistant_text", text: "old entry", timestamp: 2 },
    ]);
    const reader = createIncrementalProgressLogReader(progressLogPath(INSTANCE, runId));
    const first = reader.read();
    assert.deepEqual(entryTexts(first), ["started", "old entry"]);

    const oldIno = fs.statSync(fileFor(runId)).ino;
    const rotated = path.join(tempDir, `${runId}.rotated`);
    fs.writeFileSync(
      rotated,
      `${JSON.stringify(startFor(runId, { agents: ["new"] }))}\n` +
        `${JSON.stringify({ type: "assistant_text", text: "new entry", timestamp: 3 })}\n`,
      "utf8",
    );
    fs.renameSync(rotated, fileFor(runId));
    assert.notEqual(fs.statSync(fileFor(runId)).ino, oldIno);

    const second = reader.read();
    assert.equal(second.changed, true);
    assert.deepEqual(second.log.agents, ["new"]);
    assert.deepEqual(entryTexts(second), ["started", "new entry"]);
  });

  it("uses the opened fd for identity and size when the path is swapped right after open", () => {
    const runId = "bg-reader-open-race";
    writeLines(runId, [
      startFor(runId, { agents: ["old"] }),
      { type: "assistant_text", text: "old entry with longer text", timestamp: 2 },
    ]);
    const reader = createIncrementalProgressLogReader(progressLogPath(INSTANCE, runId));
    const rotated = path.join(tempDir, `${runId}.rotated`);
    fs.writeFileSync(
      rotated,
      `${JSON.stringify(startFor(runId, { agents: ["new"] }))}\n` +
        `${JSON.stringify({ type: "assistant_text", text: "new", timestamp: 3 })}\n`,
      "utf8",
    );
    state.raceRenameAfterOpen = { target: fileFor(runId), replacement: rotated };

    const first = reader.read();
    assert.equal(first.changed, true);
    assert.deepEqual(first.log.agents, ["old"]);
    assert.deepEqual(entryTexts(first), ["started", "old entry with longer text"]);

    const second = reader.read();
    assert.equal(second.changed, true);
    assert.deepEqual(second.log.agents, ["new"]);
    assert.deepEqual(entryTexts(second), ["started", "new"]);
  });

  it("restarts parsing when the log is truncated in place", () => {
    const runId = "bg-reader-truncate";
    writeLines(runId, [
      startFor(runId, { agents: ["old"] }),
      { type: "assistant_text", text: "first long entry", timestamp: 2 },
      { type: "assistant_text", text: "second long entry", timestamp: 3 },
    ]);
    const reader = createIncrementalProgressLogReader(progressLogPath(INSTANCE, runId));
    const first = reader.read();
    assert.equal(first.log.entries.length, 3);

    const smaller =
      `${JSON.stringify(startFor(runId, { agents: ["new"] }))}\n` +
      `${JSON.stringify({ type: "assistant_text", text: "short", timestamp: 4 })}\n`;
    assert.ok(Buffer.byteLength(smaller) < fs.statSync(fileFor(runId)).size);
    fs.writeFileSync(fileFor(runId), smaller, "utf8");

    const second = reader.read();
    assert.equal(second.changed, true);
    assert.deepEqual(second.log.agents, ["new"]);
    assert.deepEqual(entryTexts(second), ["started", "short"]);
  });
});

describe("progress log failure handling", () => {
  it("warns once on a mid-run write failure and disables later writes", () => {
    const warns = [];
    const log = createProgressLog(
      {
        instanceId: INSTANCE,
        runId: "bg-fail",
        mode: "single",
        agents: ["scout"],
        cwd: "/work",
        startedAt: 1,
      },
      (message) => warns.push(message),
    );
    log.appendEvent({ type: "assistant_text", text: "before" }, 2);

    state.failWrites = true;
    log.appendEvent({ type: "assistant_text", text: "fails" }, 3);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /Background run bg-fail: progress log write failed/);
    assert.match(warns[0], /disk full/);
    assert.match(warns[0], /continuing without a progress log/);

    state.failWrites = false;
    log.appendEvent({ type: "assistant_text", text: "ignored" }, 4);
    log.finish("completed", 5);
    assert.equal(warns.length, 1, "a failed log must warn only once");
    assert.equal(state.appends.length, 2, "no writes after the log was disabled");
    assert.deepEqual(readJsonLines("bg-fail"), [
      {
        instanceId: INSTANCE,
        runId: "bg-fail",
        mode: "single",
        agents: ["scout"],
        cwd: "/work",
        startedAt: 1,
      },
      { type: "assistant_text", text: "before", timestamp: 2 },
    ]);
  });

  it("warns once and disables writes when the log directory cannot be created", () => {
    const warns = [];
    state.failMkdir = true;
    const log = createProgressLog(
      {
        instanceId: INSTANCE,
        runId: "bg-mkdir",
        mode: "single",
        agents: ["scout"],
        cwd: "/work",
        startedAt: 1,
      },
      (message) => warns.push(message),
    );
    log.appendEvent({ type: "assistant_text", text: "x" }, 2);
    log.finish("completed", 3);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /mkdir denied/);
    assert.equal(state.appends.length, 0);
    assert.equal(fs.existsSync(fileFor("bg-mkdir")), false);
    assert.equal(typeof log.path, "string");
  });
});

describe("progress log cleanup", () => {
  it("removes old-instance and legacy logs older than 24h and keeps fresh logs and non-jsonl files", () => {
    const now = Date.now();
    const hours = 60 * 60 * 1000;
    const oldLog = path.join(tempDir, "inst-old-bg-1.jsonl");
    const oldLegacyLog = path.join(tempDir, "bg-legacy.jsonl");
    const freshLog = path.join(tempDir, "inst-new-bg-1.jsonl");
    const oldOther = path.join(tempDir, "inst-old-bg-1.txt");
    fs.writeFileSync(oldLog, "{}\n");
    fs.writeFileSync(oldLegacyLog, "{}\n");
    fs.writeFileSync(freshLog, "{}\n");
    fs.writeFileSync(oldOther, "keep\n");
    const oldTime = new Date(now - 25 * hours);
    const freshTime = new Date(now - 1 * hours);
    fs.utimesSync(oldLog, oldTime, oldTime);
    fs.utimesSync(oldLegacyLog, oldTime, oldTime);
    fs.utimesSync(oldOther, oldTime, oldTime);
    fs.utimesSync(freshLog, freshTime, freshTime);

    cleanupOldProgressLogs(now);

    assert.equal(fs.existsSync(oldLog), false, "an old-instance log older than 24h must be removed");
    assert.equal(fs.existsSync(oldLegacyLog), false, "a legacy run-only log older than 24h must be removed");
    assert.equal(fs.existsSync(freshLog), true, "a recent log must be kept");
    assert.equal(fs.existsSync(oldOther), true, "cleanup only touches .jsonl files");
  });

  it("keeps logs older than 24h relative to the provided now", () => {
    const base = 1_000_000_000_000;
    const hours = 60 * 60 * 1000;
    const oldLog = path.join(tempDir, "injected-old.jsonl");
    const freshLog = path.join(tempDir, "injected-fresh.jsonl");
    fs.writeFileSync(oldLog, "{}\n");
    fs.writeFileSync(freshLog, "{}\n");
    const oldTime = new Date(base - 30 * hours);
    const freshTime = new Date(base - 2 * hours);
    fs.utimesSync(oldLog, oldTime, oldTime);
    fs.utimesSync(freshLog, freshTime, freshTime);

    cleanupOldProgressLogs(base);
    assert.equal(fs.existsSync(oldLog), false);
    assert.equal(fs.existsSync(freshLog), true);
  });

  it("is best-effort and silent when the log directory is missing", () => {
    const originalDir = state.dir;
    state.dir = path.join(tempDir, "does-not-exist");
    try {
      assert.doesNotThrow(() => cleanupOldProgressLogs(Date.now()));
    } finally {
      state.dir = originalDir;
    }
  });
});
