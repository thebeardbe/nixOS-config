// Documentation assertions for the test-first red-proof workflow: test-writer
// writes tests and runs them red, the workflow gate owns evidence and decides
// green, the builder runs the declared test command but never reads or edits
// tests or evidence, and refactors without test changes skip the red phase.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { resolveAgentRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot([
  "AGENTS.md",
  "README.md",
  path.join("prompts", "build.md"),
  path.join("prompts", "test.md"),
]);

const read = (relative) => fs.readFileSync(path.join(AGENT_ROOT, relative), "utf8");
const flat = (text) => text.replace(/\s+/g, " ").trim();

const DOCS = {
  "AGENTS.md": flat(read("AGENTS.md")),
  "README.md": flat(read("README.md")),
  "prompts/build.md": flat(read(path.join("prompts", "build.md"))),
  "prompts/test.md": flat(read(path.join("prompts", "test.md"))),
};

describe("test-first workflow docs: AGENTS.md", () => {
  const text = DOCS["AGENTS.md"];

  it("orders test-writer red first, then builder, gate green, then reviewer", () => {
    assert.match(
      text,
      /Order matters: \*\*test-writer first\*\* \(tests red, gate writes red evidence\), then \*\*builder\*\*, then the gate runs the suite green and appends green evidence, then \*\*reviewer\*\*/i,
    );
    assert.match(text, /The test-writer writes the tests before the builder implements/i);
  });

  it("requires a plan approved with a test contract", () => {
    assert.match(text, /plan approved with a test contract/i);
  });

  it("documents evidence under the tests directory and the root fallback", () => {
    assert.match(
      text,
      /the workflow gate writes the red evidence to `tests\/test-evidence\/` or `test\/test-evidence\/` \(root `test-evidence\/` when there is no tests directory\)/i,
    );
    assert.match(text, /orchestrator commits the tests and evidence/i);
    assert.match(text, /Test evidence is written by the workflow gate, not by agents, under the tests directory/i);
  });

  it("lets the builder run the declared test command but never read or edit tests or evidence", () => {
    assert.match(
      text,
      /role guard blocks the builder from reading or editing test paths and evidence, but allows it to run the declared `workflow\.testCommand` and see its output/i,
    );
    assert.match(
      text,
      /never receive or read test code, test names or test evidence, and never edit test files or evidence/i,
    );
    assert.match(
      text,
      /builder implements and may run the declared `workflow\.testCommand` and read its output, but never reads or edits test files or evidence/i,
    );
  });

  it("keeps the test-writer off production code and evidence", () => {
    assert.match(text, /It runs them red and reports the red result/i);
    assert.match(text, /It does not touch production code or test evidence; the workflow gate writes the evidence/i);
  });

  it("makes the gate decide green with no green test-writer stage", () => {
    assert.match(
      text,
      /the workflow gate runs the suite green and appends green evidence, with no green test-writer stage/i,
    );
    assert.match(text, /The gate, not the builder's claim, decides whether the tests are green/i);
    assert.match(text, /The gate, not the builder's claim, decides green/i);
  });

  it("states that refactors without added or edited tests skip red and the push gate is unchanged", () => {
    assert.match(text, /Refactor plans with no added or edited tests skip the red phase/i);
    assert.match(text, /a rejection goes back to the builder naming the report path/i);
    assert.match(text, /Push gate behaviour is unchanged/i);
  });
});

describe("test-first workflow docs: README.md", () => {
  const text = DOCS["README.md"];

  it("documents builder test-command feedback without reading or editing tests or evidence", () => {
    assert.match(
      text,
      /`builder` - production code, build, typecheck, lint\. It may run the declared test command for feedback and read its output, but never reads or edits test files or test evidence\./i,
    );
  });

  it("documents test-writer red first and gate-owned evidence under the tests directories", () => {
    assert.match(
      text,
      /`test-writer` - writes tests first, runs them red and reports the red run; tests only, separate from the builder\./i,
    );
    assert.match(
      text,
      /The workflow gate writes test evidence under `tests\/test-evidence\/`, `test\/test-evidence\/` or root `test-evidence\/`\./i,
    );
  });

  it("documents the /test prompt as test-writer red first", () => {
    assert.match(text, /`test` \(`\/test <what>`\) - have the test-writer write tests first and run them red/i);
  });
});

describe("test-first workflow docs: prompts/build.md", () => {
  const text = DOCS["prompts/build.md"];

  it("passes the declared test command and allows running it for feedback", () => {
    assert.match(text, /Pass any relevant file paths, constraints and the declared `workflow\.testCommand`\./i);
    assert.match(
      text,
      /The builder may run that test command for feedback and read its output, but it must not read, create or edit test files or test evidence\./i,
    );
  });

  it("forbids pasting test files, names or evidence into the builder task", () => {
    assert.match(text, /Do not paste test files, test names or test evidence into the builder's task\./i);
  });
});

describe("test-first workflow docs: prompts/test.md", () => {
  const text = DOCS["prompts/test.md"];

  it("makes the test-writer write tests first and run them red", () => {
    assert.match(text, /description: Have the test-writer write tests first and run them red for a change/i);
    assert.match(
      text,
      /Start agent `test-writer` in the background with `subagent_start` to write the tests first for the following and run them red \(expected failure\)/i,
    );
  });

  it("assigns red evidence to the workflow gate and forbids pasting evidence to the builder", () => {
    assert.match(text, /The workflow gate writes the red evidence, not the test-writer\./i);
    assert.match(text, /do not paste test source or test evidence into a builder task/i);
  });
});

describe("test-first workflow docs: no stale builder-then-test-writer order", () => {
  const stalePatterns = [
    ["builder first", /\bbuilder first\b/i],
    ["builder then test-writer", /\bbuilder\b\s*,?\s*then\s+(?:the\s+)?`?test-writer`?/i],
    ["builder before test-writer", /\bbuilder\b\s+before\s+(?:the\s+)?`?test-writer`?/i],
    ["then test-writer", /\bthen\s+(?:the\s+)?`?test-writer`?/i],
    ["test-writer after builder", /\btest-writer\b\s+(?:after|following)\s+(?:the\s+)?`?builder`?/i],
  ];

  for (const [name, text] of Object.entries(DOCS)) {
    it(`${name} contains no stale builder-then-test-writer order`, () => {
      for (const [label, pattern] of stalePatterns) {
        assert.doesNotMatch(text, pattern, `${name} must not describe stale order: ${label}`);
      }
    });
  }
});
