// Tests for extensions/subagent/background-progress.ts (pure, no I/O).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot(
  path.join("extensions", "subagent", "background-progress.ts"),
);
const load = (relative) => import(pathToFileURL(path.join(AGENT_ROOT, relative)).href);

const {
  MAX_PROGRESS_ENTRIES,
  MAX_PROGRESS_ENTRY_CHARS,
  MAX_PROGRESS_SNIPPET_CHARS,
  sanitizeTerminalText,
  collapseWhitespace,
  truncateProgressText,
  formatToolSummary,
  createToolStartEvent,
  createToolEndEvent,
  createAssistantTextEvent,
  appendProgressEntry,
  trimProgressEntries,
  createProgressTracker,
  truncateLine,
  wrapText,
  formatProgressHeader,
  renderProgressLines,
} = await load(path.join("extensions", "subagent", "background-progress.ts"));

const ELLIPSIS = "\u2026";
const CONTROL_BYTES = /[\u0000-\u001f\u007f-\u009f]/;
const OSC_7501 = "\x1b]7501;state=working:app=pi\x1b\\";

describe("progress text helpers", () => {
  it("exposes the documented caps", () => {
    assert.equal(MAX_PROGRESS_ENTRIES, 400);
    assert.equal(MAX_PROGRESS_ENTRY_CHARS, 200);
    assert.equal(MAX_PROGRESS_SNIPPET_CHARS, 160);
  });

  it("collapseWhitespace collapses runs and trims", () => {
    assert.equal(collapseWhitespace("  a \n\t b   c  "), "a b c");
    assert.equal(collapseWhitespace("\n\r\t"), "");
    assert.equal(collapseWhitespace("h\u00e9llo \u{1F680}  world"), "h\u00e9llo \u{1F680} world");
  });

  it("sanitizeTerminalText replaces ESC, BEL, CR, OSC 7501 and C1 controls with spaces", () => {
    assert.equal(sanitizeTerminalText("a\x1bb"), "a b");
    assert.equal(sanitizeTerminalText("a\x00\x07\x1f\x7f\u0085\u009bb"), "a b");
    assert.equal(sanitizeTerminalText(OSC_7501), " ]7501;state=working:app=pi \\");
    assert.equal(CONTROL_BYTES.test(sanitizeTerminalText(`x\x1b\x07\r\u009b${OSC_7501}y`)), false);
  });

  it("collapseWhitespace removes control sequences before collapsing spaces", () => {
    assert.equal(collapseWhitespace("a\x1b[31mred\x07 \r\nblue\u009b"), "a [31mred blue");
    assert.equal(CONTROL_BYTES.test(collapseWhitespace(`a${OSC_7501}b`)), false);
  });

  it("replaces control bytes before truncating so escape bytes cannot leak or distort the cap", () => {
    const raw = `${"a".repeat(198)}\x1b\x1b\x1btail`;
    const out = truncateProgressText(raw, 200);
    assert.equal(out, `${"a".repeat(198)} ${ELLIPSIS}`);
    assert.equal(out.length, 200);
    assert.equal(CONTROL_BYTES.test(out), false);

    const longRaw = `${"a".repeat(195)}\x1b]7501;state=working\x07${"b".repeat(20)}`;
    const longOut = truncateProgressText(longRaw, 200);
    assert.equal(longOut.length, 200);
    assert.equal(longOut.endsWith(ELLIPSIS), true);
    assert.equal(CONTROL_BYTES.test(longOut), false);

    assert.equal(CONTROL_BYTES.test(wrapText(`a\x1bb\u009bc`, 10).join("")), false);
    assert.deepEqual(wrapText(`a\x1bb\u009bc`, 10), ["a b c"]);
    assert.equal(CONTROL_BYTES.test(truncateLine(`a\x1b${"b".repeat(200)}`, 20)), false);
    assert.equal(
      CONTROL_BYTES.test(formatToolSummary("bash", { command: "echo \x1b[31mhi\x07" })),
      false,
    );
  });

  it("truncateProgressText collapses whitespace, respects the boundary and appends an ellipsis", () => {
    assert.equal(truncateProgressText("a".repeat(200), 200), "a".repeat(200));
    const over = truncateProgressText("a".repeat(201), 200);
    assert.equal(over.length, 200);
    assert.equal(over, `${"a".repeat(199)}${ELLIPSIS}`);
    assert.equal(truncateProgressText("a".repeat(200)), "a".repeat(200));
    assert.equal(truncateProgressText("a".repeat(201)).length, 200);
    assert.equal(truncateProgressText("  one\n  two  ", 50), "one two");
    assert.equal(truncateProgressText("abc", 0), "");
    assert.equal(truncateProgressText("abc", -3), "");
    assert.equal(truncateProgressText("abc", 1), ELLIPSIS);
    assert.equal(truncateProgressText("ab", 1), ELLIPSIS);
    assert.equal(truncateProgressText("h\u00e9llo \u{1F680}", 20), "h\u00e9llo \u{1F680}");
  });

  it("formatToolSummary picks tool-specific summaries for bash and path tools", () => {
    assert.equal(formatToolSummary("bash", { command: "sleep 1" }), "bash: sleep 1");
    assert.equal(formatToolSummary("read", { path: "src/a.ts" }), "read: src/a.ts");
    assert.equal(formatToolSummary("write", { file_path: "/tmp/out.txt" }), "write: /tmp/out.txt");
    assert.equal(formatToolSummary("edit", { path: "x.ts" }), "edit: x.ts");
    assert.equal(formatToolSummary("bash", { command: "echo\nhi" }), "bash: echo hi");
  });

  it("formatToolSummary falls back to string args, generic key/value pairs and the tool name", () => {
    assert.equal(formatToolSummary("search", "plain query"), "search: plain query");
    assert.equal(
      formatToolSummary("search", { query: "x", limit: 5, ignored: true }),
      "search: query=x, limit=5",
    );
    assert.equal(
      formatToolSummary("custom", { a: null, b: { nested: 1 }, c: undefined }),
      "custom: a=null, b={\"nested\":1}",
    );
    assert.equal(formatToolSummary("custom", { a: undefined }), "custom");
    assert.equal(formatToolSummary("custom", []), "custom");
    assert.equal(formatToolSummary("   ", undefined), "tool");
    assert.equal(formatToolSummary("read", { path: "p".repeat(300) }).length, 200);
  });

  it("createToolStartEvent produces a normalized tool_start event", () => {
    assert.deepEqual(createToolStartEvent("bash", { command: " sleep  1 " }), {
      type: "tool_start",
      tool: "bash",
      summary: "bash: sleep 1",
    });
  });

  it("createToolEndEvent extracts the first line snippet and optional duration", () => {
    assert.deepEqual(
      createToolEndEvent({
        toolName: "bash",
        result: "\n  first   line \nsecond line\n",
        durationMs: 1200,
      }),
      { type: "tool_end", tool: "bash", ok: true, text: "first line", durationMs: 1200 },
    );
    assert.deepEqual(
      createToolEndEvent({
        toolName: "bash",
        isError: true,
        result: { content: [{ text: "line one\nline two" }] },
        durationMs: -5,
      }),
      { type: "tool_end", tool: "bash", ok: false, text: "line one", durationMs: 0 },
    );
    assert.deepEqual(createToolEndEvent({ toolName: "read", result: { text: "ok" } }), {
      type: "tool_end",
      tool: "read",
      ok: true,
      text: "ok",
    });
    assert.deepEqual(
      createToolEndEvent({ toolName: "read", result: "x", durationMs: Number.NaN }),
      { type: "tool_end", tool: "read", ok: true, text: "x" },
    );
    assert.deepEqual(
      createToolEndEvent({ toolName: "read", result: "x", durationMs: Number.POSITIVE_INFINITY }),
      { type: "tool_end", tool: "read", ok: true, text: "x" },
    );
    assert.equal(
      createToolEndEvent({ toolName: "read", result: "a".repeat(300) }).text.length,
      160,
    );
  });

  it("createAssistantTextEvent uses the first non-empty line of text content and ignores empty messages", () => {
    assert.deepEqual(
      createAssistantTextEvent({
        content: [
          { type: "text", text: "  hello   world\nsecond" },
          { type: "tool_use", text: "ignored" },
        ],
      }),
      { type: "assistant_text", text: "hello world" },
    );
    assert.deepEqual(createAssistantTextEvent({ content: "plain\nsecond" }), {
      type: "assistant_text",
      text: "plain",
    });
    assert.equal(createAssistantTextEvent({ content: [{ type: "tool_use" }] }), undefined);
    assert.equal(createAssistantTextEvent({ content: " \n\t " }), undefined);
    assert.equal(createAssistantTextEvent({ content: "" }), undefined);
    assert.equal(createAssistantTextEvent(undefined), undefined);
    assert.equal(
      createAssistantTextEvent({ content: "z".repeat(300) }).text.length,
      160,
    );
  });
});

describe("progress ring buffer", () => {
  it("appendProgressEntry trims to the requested limit and keeps the newest", () => {
    const entries = [{ kind: "state", text: "started" }];
    appendProgressEntry(entries, { kind: "assistant", text: "a" }, 2);
    appendProgressEntry(entries, { kind: "assistant", text: "b" }, 2);
    appendProgressEntry(entries, { kind: "assistant", text: "c" }, 2);
    assert.deepEqual(entries.map((entry) => entry.text), ["b", "c"]);
  });

  it("trimProgressEntries coerces the limit to at least one", () => {
    const entries = [
      { kind: "state", text: "a" },
      { kind: "state", text: "b" },
    ];
    trimProgressEntries(entries, 0);
    assert.deepEqual(entries.map((entry) => entry.text), ["b"]);
    trimProgressEntries(entries, 10);
    assert.deepEqual(entries.map((entry) => entry.text), ["b"]);
  });

  it("bounds a tracker at the default 400 entries and evicts the oldest", () => {
    const tracker = createProgressTracker();
    tracker.start();
    for (let i = 0; i < 405; i++) {
      tracker.append({ type: "assistant_text", text: `m${i}` });
    }
    assert.equal(tracker.entries.length, 400);
    assert.equal(tracker.entries[0].text, "m5");
    assert.equal(tracker.entries.at(-1).text, "m404");
  });

  it("honours a custom maxEntries option", () => {
    const tracker = createProgressTracker({ maxEntries: 3 });
    tracker.start();
    for (const text of ["a", "b", "c", "d"]) {
      tracker.append({ type: "assistant_text", text });
    }
    assert.deepEqual(tracker.entries.map((entry) => entry.text), ["b", "c", "d"]);
  });

  it("trim keeps the newest entries up to the given limit", () => {
    const tracker = createProgressTracker();
    tracker.start();
    for (const text of ["a", "b", "c"]) tracker.append({ type: "assistant_text", text });
    tracker.trim(2);
    assert.deepEqual(tracker.entries.map((entry) => entry.text), ["b", "c"]);
  });
});

describe("progress tracker state and activity", () => {
  it("start moves idle to running with the initial activity and started entry", () => {
    const tracker = createProgressTracker();
    assert.equal(tracker.state, "idle");
    assert.equal(tracker.currentActivity, undefined);
    assert.deepEqual(tracker.entries, []);

    tracker.start();
    assert.equal(tracker.state, "running");
    assert.equal(tracker.currentActivity, "writing response");
    assert.deepEqual(tracker.entries, [{ kind: "state", text: "started" }]);

    tracker.start();
    assert.equal(tracker.entries.length, 1, "start is idempotent");
  });

  it("ignores events while idle", () => {
    const tracker = createProgressTracker();
    tracker.append({ type: "tool_start", tool: "bash", summary: "bash: x" });
    tracker.finish("completed");
    assert.equal(tracker.state, "idle");
    assert.deepEqual(tracker.entries, []);
    assert.equal(tracker.currentActivity, undefined);
  });

  it("records tool_start with its summary as activity and entry", () => {
    const tracker = createProgressTracker();
    tracker.start();
    tracker.append({ type: "tool_start", tool: "bash", summary: "bash: sleep 1" });
    assert.equal(tracker.currentActivity, "bash: sleep 1");
    assert.deepEqual(tracker.entries.at(-1), { kind: "tool_start", text: "bash: sleep 1" });

    tracker.append({ type: "tool_start", tool: "read", summary: "" });
    assert.equal(tracker.currentActivity, "read");
    assert.deepEqual(tracker.entries.at(-1), { kind: "tool_start", text: "read" });
  });

  it("records tool_end formatting duration, status and snippet and resets activity", () => {
    const tracker = createProgressTracker();
    tracker.start();
    tracker.append({ type: "tool_start", tool: "bash", summary: "bash: sleep 1" });
    tracker.append({ type: "tool_end", tool: "bash", ok: true, durationMs: 1234, text: "out" });
    assert.equal(tracker.currentActivity, "writing response");
    assert.deepEqual(tracker.entries.at(-1), { kind: "tool_end", text: "bash ok 1.2s: out" });

    tracker.append({ type: "tool_end", tool: "read", ok: true, durationMs: 42 });
    assert.deepEqual(tracker.entries.at(-1), { kind: "tool_end", text: "read ok 42ms" });

    tracker.append({ type: "tool_end", tool: "read", ok: false, text: "denied" });
    assert.deepEqual(tracker.entries.at(-1), { kind: "tool_end", text: "read error: denied" });

    tracker.append({ type: "tool_end", tool: "bash", ok: false, durationMs: 500, text: "boom" });
    assert.deepEqual(tracker.entries.at(-1), { kind: "tool_end", text: "bash error 500ms: boom" });
  });

  it("records assistant_text snippets and resets activity even for empty text", () => {
    const tracker = createProgressTracker();
    tracker.start();
    tracker.append({ type: "tool_start", tool: "bash", summary: "bash: x" });
    tracker.append({ type: "assistant_text", text: "  hello\nworld" });
    assert.equal(tracker.currentActivity, "writing response");
    assert.deepEqual(tracker.entries.at(-1), { kind: "assistant", text: "hello world" });

    const before = tracker.entries.length;
    tracker.append({ type: "tool_start", tool: "bash", summary: "bash: y" });
    tracker.append({ type: "assistant_text", text: "" });
    assert.equal(tracker.currentActivity, "writing response");
    assert.equal(tracker.entries.length, before + 1, "empty assistant text adds no entry");
    assert.equal(tracker.entries.at(-1).kind, "tool_start");
  });

  it("collapses whitespace and caps each entry at 200 characters", () => {
    const tracker = createProgressTracker();
    tracker.start();
    tracker.append({ type: "tool_start", tool: "bash", summary: `bash: ${"x".repeat(300)}` });
    const entry = tracker.entries.at(-1);
    assert.equal(entry.text.length, 200);
    assert.equal(entry.text.endsWith(ELLIPSIS), true);
    assert.equal(entry.text.includes("  "), false);
  });

  it("finish records a state entry, clears activity and ignores repeats", () => {
    const tracker = createProgressTracker();
    tracker.start();
    tracker.append({ type: "tool_start", tool: "bash", summary: "bash: x" });
    tracker.finish("failed", "2/2 failed");
    assert.equal(tracker.state, "failed");
    assert.equal(tracker.currentActivity, undefined);
    assert.deepEqual(tracker.entries.at(-1), { kind: "state", text: "failed: 2/2 failed" });

    const count = tracker.entries.length;
    tracker.finish("completed");
    tracker.append({ type: "assistant_text", text: "late" });
    assert.equal(tracker.state, "failed");
    assert.equal(tracker.entries.length, count);
    assert.deepEqual(tracker.entries.at(-1), { kind: "state", text: "failed: 2/2 failed" });
  });

  it("finish omits a redundant outcome equal to the state", () => {
    const tracker = createProgressTracker();
    tracker.start();
    tracker.finish("completed", "completed");
    assert.deepEqual(tracker.entries.at(-1), { kind: "state", text: "completed" });

    const idle = createProgressTracker();
    idle.finish("cancelled");
    assert.equal(idle.state, "idle");
  });
});

describe("width-aware rendering", () => {
  const baseInput = {
    runId: "bg-1",
    mode: "single",
    agents: ["scout"],
    state: "running",
    elapsedSeconds: 3,
    activity: "bash: sleep 1",
    entries: [
      { kind: "tool_start", text: "bash: sleep 1" },
      { kind: "assistant", text: "hello world" },
    ],
    width: 80,
  };

  it("formatProgressHeader includes optional mode and activity", () => {
    assert.equal(
      formatProgressHeader(baseInput),
      "bg-1 | single | scout | running | 3s | bash: sleep 1",
    );
    assert.equal(
      formatProgressHeader({ ...baseInput, mode: undefined }),
      "bg-1 | scout | running | 3s | bash: sleep 1",
    );
    assert.equal(
      formatProgressHeader({ ...baseInput, mode: undefined, activity: undefined }),
      "bg-1 | scout | running | 3s",
    );
    assert.equal(
      formatProgressHeader({
        ...baseInput,
        agents: [],
        elapsedSeconds: -5,
        activity: undefined,
      }),
      "bg-1 | single | unknown | running | 0s",
    );
    assert.equal(
      formatProgressHeader({
        ...baseInput,
        elapsedSeconds: Number.NaN,
        activity: undefined,
      }),
      "bg-1 | single | scout | running | 0s",
    );
  });

  it("truncateLine collapses whitespace and fits the width with an ellipsis", () => {
    assert.equal(truncateLine("a b  c", 10), "a b c");
    assert.equal(truncateLine("a b c", 3), `a ${ELLIPSIS}`);
    assert.equal(truncateLine("a b c", 1), ELLIPSIS);
    assert.equal(truncateLine("abc", 4), "abc");
    assert.equal(truncateLine("abcdef", 2.9), `a${ELLIPSIS}`);
  });

  it("wrapText wraps on word boundaries, hard-splits long words and handles empty text", () => {
    assert.deepEqual(wrapText("hello world foo", 10), ["hello", "world foo"]);
    assert.deepEqual(wrapText("abcdefghij", 4), ["abcd", "efgh", "ij"]);
    assert.deepEqual(wrapText("  a   b  ", 10), ["a b"]);
    assert.deepEqual(wrapText("", 10), [""]);
    assert.deepEqual(wrapText("a", 1), ["a"]);
  });

  it("renders the header and entries without height", () => {
    assert.deepEqual(renderProgressLines(baseInput), [
      "bg-1 | single | scout | running | 3s | bash: sleep 1",
      "bash: sleep 1",
      "hello world",
    ]);
  });

  it("wraps header and entries to the requested width", () => {
    const lines = renderProgressLines({
      ...baseInput,
      width: 20,
      entries: [
        { kind: "tool_start", text: "bash: a long command here" },
        { kind: "assistant", text: "supercalifragilisticexpialidocious" },
      ],
    });
    assert.ok(lines.length > 3);
    for (const line of lines) {
      assert.ok(line.length <= 20, `${line} should fit width 20`);
    }
    assert.equal(lines.join(" ").includes("bash: a long command"), true);
    assert.equal(lines.some((line) => line.includes("supercalifragilisticexpialidocious")), false);
    assert.equal(lines.some((line) => line.includes("supercalifragi")), true);
  });

  it("fits the tail entries into height and drops the oldest lines", () => {
    const entries = [1, 2, 3, 4, 5].map((n) => ({ kind: "assistant", text: `e${n}` }));
    const lines = renderProgressLines({
      ...baseInput,
      width: 200,
      entries,
      height: 3,
    });
    assert.deepEqual(lines, [
      "bg-1 | single | scout | running | 3s | bash: sleep 1",
      "e4",
      "e5",
    ]);
  });

  it("applies scrollOffset backwards through the transcript", () => {
    const entries = [1, 2, 3, 4, 5].map((n) => ({ kind: "assistant", text: `e${n}` }));
    const lines = renderProgressLines({
      ...baseInput,
      width: 200,
      entries,
      height: 3,
      scrollOffset: 1,
    });
    assert.deepEqual(lines, [
      "bg-1 | single | scout | running | 3s | bash: sleep 1",
      "e3",
      "e4",
    ]);
    const clamped = renderProgressLines({
      ...baseInput,
      width: 200,
      entries,
      height: 3,
      scrollOffset: 99,
    });
    assert.deepEqual(clamped, ["bg-1 | single | scout | running | 3s | bash: sleep 1"]);
    const negative = renderProgressLines({
      ...baseInput,
      width: 200,
      entries,
      height: 3,
      scrollOffset: -4,
    });
    assert.deepEqual(negative, [
      "bg-1 | single | scout | running | 3s | bash: sleep 1",
      "e4",
      "e5",
    ]);
  });

  it("handles zero, one and header-only heights", () => {
    assert.deepEqual(renderProgressLines({ ...baseInput, height: 0 }), []);
    assert.deepEqual(renderProgressLines({ ...baseInput, height: 1 }), [
      "bg-1 | single | scout | running | 3s | bash: sleep 1",
    ]);
    const wrappedHeader = renderProgressLines({
      ...baseInput,
      width: 10,
      height: 2,
    });
    assert.equal(wrappedHeader.length, 2);
    assert.ok(wrappedHeader.every((line) => line.length <= 10));
  });

  it("never renders raw control bytes from malicious entries or header fields", () => {
    const malicious = `\x1b[31mred\x07\r\u009b${OSC_7501}`;
    const lines = renderProgressLines({
      runId: "bg-\x1b[2J",
      mode: "single\x07",
      agents: ["scout\x1b]7501;x"],
      state: "running\u009b",
      elapsedSeconds: 4,
      activity: "bash: \x1b[31mrm\x07",
      entries: [
        { kind: "assistant", text: `hello ${malicious} world` },
        { kind: "tool_start", text: OSC_7501 },
        { kind: "tool_end", text: "ok\u0000\u007f" },
      ],
      width: 200,
    });
    assert.ok(lines.length >= 3);
    for (const line of lines) {
      assert.equal(CONTROL_BYTES.test(line), false, `${JSON.stringify(line)} contains a control byte`);
    }
    const joined = lines.join("\n");
    assert.equal(joined.includes("\x1b"), false);
    assert.equal(joined.includes("\x07"), false);
    assert.equal(joined.includes("\u009b"), false);
    assert.equal(joined.includes("hello"), true);
    assert.equal(joined.includes("world"), true);
  });

  it("uses the 100-column default width and clamps tiny widths to one column", () => {
    const longEntry = "w".repeat(180);
    const defaultWidth = renderProgressLines({
      ...baseInput,
      width: undefined,
      entries: [{ kind: "assistant", text: longEntry }],
    });
    assert.ok(defaultWidth.every((line) => line.length <= 100));
    assert.ok(defaultWidth.length > 2);

    const tiny = renderProgressLines({
      ...baseInput,
      width: 0,
      entries: [{ kind: "assistant", text: "ab" }],
    });
    assert.ok(tiny.length > 0);
    assert.ok(tiny.every((line) => line.length <= 1));
  });
});
