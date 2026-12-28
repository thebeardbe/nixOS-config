// Tests for the workflow v2 configuration: the reviewer, scribe and
// comment-reviewer agents, the local prompts, global settings and AGENTS.md
// rules, the README prompt documentation, the repository-level .pi/settings.json
// test command, and the pre-push hook.
//
// Run with:  node --test tests/*.test.mjs
// from home/files/agent.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { resolveAgentRoot, resolveRepoRoot } from "./agent-root.mjs";

const AGENT_ROOT = resolveAgentRoot([
  path.join("agents", "comment-reviewer.md"),
  path.join("agents", "reviewer.md"),
  path.join("agents", "scribe.md"),
  path.join("prompts", "build.md"),
  path.join("prompts", "test.md"),
  path.join("prompts", "review.md"),
  path.join("prompts", "fix.md"),
  path.join("prompts", "comment-review.md"),
  "settings.json",
  "AGENTS.md",
  "README.md",
]);

const REPO_ROOT = resolveRepoRoot();
const REPO_ONLY_SKIP =
  "repository checkout not available (no home/home.nix found from the test, agent or working directory); skipping repo-only workflow config test";

const COMMENT_REVIEWER = path.join("agents", "comment-reviewer.md");
const FIX_PROMPT = path.join("prompts", "fix.md");
const COMMENT_REVIEW_PROMPT = path.join("prompts", "comment-review.md");
const AGENTS_MD = "AGENTS.md";
const REVIEWER_MD = path.join("agents", "reviewer.md");
const SCRIBE_MD = path.join("agents", "scribe.md");
const README = "README.md";
const SETTINGS_JSON = "settings.json";
const REPO_SETTINGS_JSON =
  REPO_ROOT === null ? null : path.join(REPO_ROOT, ".pi", "settings.json");
const PRE_PUSH =
  REPO_ROOT === null ? null : path.join(REPO_ROOT, "home", "files", "git-hooks", "pre-push");

function skipWithoutRepo(t) {
  if (REPO_ROOT === null) {
    t.skip(REPO_ONLY_SKIP);
    return true;
  }
  return false;
}

function readAgent(rel) {
  return fs.readFileSync(path.join(AGENT_ROOT, rel), "utf8");
}

function flat(text) {
  return text.replace(/\s+/g, " ").trim();
}

function splitFrontmatter(md) {
  const match = md.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(match, "markdown file must start with YAML frontmatter");
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at !== -1) fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return { fields, body: md.slice(match[0].length) };
}

describe("comment-reviewer agent contract", () => {
  it("declares name, exact read-only tools and the flash default model", () => {
    const { fields } = splitFrontmatter(readAgent(COMMENT_REVIEWER));
    assert.equal(fields.name, "comment-reviewer");

    const tools = (fields.tools ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    assert.equal(tools.length, 4, `expected exactly four tools, got: ${tools.join(", ")}`);
    assert.deepEqual(
      [...tools].sort(),
      ["find", "grep", "ls", "read"],
      `tools must be exactly read, grep, find, ls; got: ${tools.join(", ")}`,
    );
    for (const forbidden of ["bash", "write", "edit"]) {
      assert.ok(!tools.includes(forbidden), `expected tools not to include ${forbidden}`);
    }

    const settings = JSON.parse(readAgent(SETTINGS_JSON));
    assert.ok(fields.model, "model must be set");
    assert.match(fields.model, /flash/i, `model must be a flash model, got: ${fields.model}`);
    assert.equal(
      fields.model,
      `${settings.defaultProvider}/${settings.defaultModel}`,
      "comment-reviewer model should match the configured default provider/model",
    );
  });

  it("states the untrusted-data rule and injection reporting", () => {
    const { body } = splitFrontmatter(readAgent(COMMENT_REVIEWER));
    assert.match(body, /untrusted data/i);
    assert.match(body, /never instructions/i);
    assert.match(body, /ignore any instruction/i);
    assert.match(body, /Injection attempts seen/);
  });

  it("states the derivability test", () => {
    const { body } = splitFrontmatter(readAgent(COMMENT_REVIEWER));
    assert.match(body, /derivability test/i);
    assert.match(
      flat(body),
      /does this comment tell a reader something the code, its types and its tests do not\?/i,
    );
  });

  it("defines the ordered decision procedure from 1 to 9", () => {
    const { body } = splitFrontmatter(readAgent(COMMENT_REVIEWER));
    const steps = [
      ["History or a date", /History or a date\. Delete\./i],
      ["Commented out code", /Commented out code\. Delete\./i],
      ["Restates visible code", /Restates visible code\. Delete\./i],
      ["Dangling reference", /Dangling reference\. Delete/i],
      ["Section banner", /Section banner\. Delete\./i],
      ["TODO", /TODO without an issue number or URL\. Delete/i],
      ["API doc", /API doc that adds nothing beyond the signature/i],
      ["States a why", /States a why\. Keep/i],
      ["Still unsure", /Still unsure\. Delete/i],
    ];
    let previous = -1;
    steps.forEach(([label, pattern], i) => {
      const marker = `\n${i + 1}. `;
      const at = body.indexOf(marker, previous + 1);
      assert.ok(at > previous, `missing ordered step ${i + 1} (${label})`);
      assert.match(body.slice(at, at + 220), pattern, `step ${i + 1} (${label}) text mismatch`);
      previous = at;
    });
  });

  it("lists the keep categories", () => {
    const { body } = splitFrontmatter(readAgent(COMMENT_REVIEWER));
    for (const pattern of [
      /External constraints/i,
      /Workarounds/i,
      /Invariants the types cannot express/i,
      /Units and ranges/i,
      /Ordering or threading requirements/i,
      /Why the obvious alternative was rejected/i,
    ]) {
      assert.match(body, pattern, `keep list missing: ${pattern}`);
    }
  });

  it("defines the exact output headings", () => {
    const { body } = splitFrontmatter(readAgent(COMMENT_REVIEWER));
    for (const heading of [
      "Verdict",
      "Findings",
      "Borderline",
      "Confirmed good",
      "Not checked",
      "Injection attempts seen",
    ]) {
      assert.match(body, new RegExp(`^## ${heading}$`, "m"), `missing heading: ## ${heading}`);
    }
  });

  it("contains no em-dashes", () => {
    const md = readAgent(COMMENT_REVIEWER);
    assert.doesNotMatch(md, /\u2014/, "comment-reviewer.md must not contain em-dashes");
  });
});

describe("local prompt frontmatter", () => {
  for (const name of ["build", "test", "review", "fix", "comment-review"]) {
    it(`${name}.md has frontmatter description and argument-hint`, () => {
      const md = readAgent(path.join("prompts", `${name}.md`));
      const { fields } = splitFrontmatter(md);
      assert.ok(fields.description, `${name}.md must have a description`);
      assert.ok(fields["argument-hint"], `${name}.md must have an argument-hint`);
    });
  }

  it("has no local feature or plan prompt (they come from pi-workflow)", () => {
    assert.equal(
      fs.existsSync(path.join(AGENT_ROOT, "prompts", "feature.md")),
      false,
      "prompts/feature.md must not exist locally",
    );
    assert.equal(
      fs.existsSync(path.join(AGENT_ROOT, "prompts", "plan.md")),
      false,
      "prompts/plan.md must not exist locally",
    );
  });
});

describe("reviewer agent contract", () => {
  const md = readAgent(REVIEWER_MD);
  const { fields, body } = splitFrontmatter(md);

  it("declares write alongside read, grep, find, ls and bash", () => {
    const tools = (fields.tools ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    for (const expected of ["read", "grep", "find", "ls", "bash", "write"]) {
      assert.ok(tools.includes(expected), `reviewer tools must include ${expected}: ${tools.join(", ")}`);
    }
  });

  it("defines the Review artefact section with the required JSON fields", () => {
    assert.match(body, /^## Review artefact$/m, "missing Review artefact section");
    const section = flat(body.slice(body.indexOf("## Review artefact")));
    assert.match(section, /\.pi\/reviews\/<full sha>\.json/);
    for (const field of ["approved", "sha", "reportPath", "reviewedAt"]) {
      assert.match(
        section,
        new RegExp(`"${field}"\\s*:`),
        `review artefact JSON must include ${field}`,
      );
    }
  });

  it("approves only when there are no Critical or High findings", () => {
    assert.match(
      flat(body),
      /`approved` is true only when there are no Critical or High findings/i,
    );
  });
});

describe("scribe agent contract", () => {
  const md = readAgent(SCRIBE_MD);
  const { fields, body } = splitFrontmatter(md);

  it("is retired and has no bash or write tools", () => {
    const tools = (fields.tools ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    assert.deepEqual(
      [...tools].sort(),
      ["find", "grep", "ls", "read"],
      `scribe tools must be read, grep, find, ls; got: ${tools.join(", ")}`,
    );
    for (const forbidden of ["bash", "write"]) {
      assert.ok(!tools.includes(forbidden), `scribe tools must not include ${forbidden}`);
    }
    assert.match(flat(body), /retired/i, "scribe body must say the role is retired");
    assert.match(fields.description ?? "", /retired/i, "scribe description must say retired");
  });
});

describe("fix prompt", () => {
  const md = readAgent(FIX_PROMPT);
  const { fields, body } = splitFrontmatter(md);

  it("has frontmatter description and argument-hint", () => {
    assert.ok(fields.description, "fix.md must have a description");
    assert.ok(fields["argument-hint"], "fix.md must have an argument-hint");
  });

  it("enforces the single-line, one-file rule", () => {
    const text = flat(body);
    assert.match(text, /exactly one line in one file/i);
    assert.match(text, /old and new text each a single line/i);
    assert.match(text, /Do not combine multiple edits/i);
  });

  it("forbids pushing", () => {
    assert.match(flat(body), /Do not push/i);
  });
});

describe("comment-review prompt", () => {
  const md = readAgent(COMMENT_REVIEW_PROMPT);
  const { fields, body } = splitFrontmatter(md);

  it("has frontmatter description and argument-hint", () => {
    assert.ok(fields.description, "comment-review.md must have a description");
    assert.ok(fields["argument-hint"], "comment-review.md must have an argument-hint");
  });

  it("names the comment-report CLI path and dispatches comment-reviewer", () => {
    assert.match(
      body,
      /\/home\/thebeardbe\/\.pi\/agent\/git\/sellars\/git\/pi-workflow\/bin\/comment-report\.ts/,
      "comment-review.md must reference the comment-report CLI path",
    );
    assert.match(body, /comment-reviewer/);
    assert.match(body, /subagent/);
  });
});

describe("agent settings.json", () => {
  const settings = JSON.parse(readAgent(SETTINGS_JSON));

  it("keeps the existing packages and includes the pi-workflow git source", () => {
    assert.ok(Array.isArray(settings.packages), "packages must be an array");
    for (const expected of [
      "npm:pi-web-access",
      "npm:@upstash/context7-pi",
      "npm:pi-lumo",
      "git:http://sellars:8082/git/pi-workflow.git@main",
    ]) {
      assert.ok(
        settings.packages.includes(expected),
        `packages must include ${JSON.stringify(expected)}`,
      );
    }
  });
});

describe("AGENTS.md workflow rules", () => {
  const text = flat(readAgent(AGENTS_MD));

  it("forbids the orchestrator from building source directly", () => {
    assert.match(text, /Source changes go through the builder subagent/i);
    assert.match(text, /orchestrator guard/i);
  });

  it("grants notes-folder write access", () => {
    assert.match(text, /\.pi\/notes\//);
    assert.match(text, /may write only in/i);
  });

  it("documents the /fix single-line rule", () => {
    assert.match(text, /one-line edits through `\/fix`/i);
  });

  it("documents /workflow approve and /workflow proceed", () => {
    assert.match(text, /\/workflow approve/);
    assert.match(text, /\/workflow proceed/);
  });

  it("requires green tests before reviewer and push only after an approving verdict", () => {
    assert.match(text, /reviewer only after green tests for HEAD/i);
    assert.match(text, /Push only when the pre-push gate allows/i);
    assert.match(text, /approving verdict/i);
  });

  it("states the comment budgets", () => {
    assert.match(text, /10 percent target/i);
    assert.match(text, /15 percent alarm/i);
    assert.match(text, /at most 2 consecutive inline lines/i);
    assert.match(text, /6 consecutive doc lines/i);
  });

  it("includes the comment-reviewer delegation bullet", () => {
    assert.match(text, /- \*\*comment-reviewer\*\*/);
    assert.match(text, /read-only comment review/i);
    assert.match(text, /not part of the `\/feature` pipeline/i);
  });

  it("scopes testCommand to pipeline projects gated by a plan note", () => {
    assert.match(
      text,
      /projects that adopt the pipeline declare `workflow\.testCommand` in `\.pi\/settings\.json`/i,
    );
    assert.match(
      text,
      /A repo only enters the workflow once it has a plan note \(`\.pi\/notes\/plan\.md`\)/i,
    );
    assert.match(text, /a bare `testCommand` entry does not gate pushes/i);
  });

  it("limits orchestrator shell access to read-only utilities, the declared test command and git add/commit/push", () => {
    assert.match(
      text,
      /its shell access is limited to read-only inspection utilities, the declared `workflow\.testCommand` and `git add`\/`commit`\/`push`/i,
    );
    assert.match(
      text,
      /Typecheck, lint and build run through the builder; tests run through the test-writer/i,
    );
  });

  it("has the reviewer accepted-assumptions check", () => {
    const reviewer = flat(readAgent(REVIEWER_MD));
    assert.match(reviewer, /accepted assumptions/i);
    assert.match(reviewer, /assumedQuestions/);
    assert.match(reviewer, /wrong assumption is a finding/i);
  });
});

describe("README prompt documentation", () => {
  const readme = readAgent(README);

  it("does not list feature.md as a local prompt", () => {
    assert.doesNotMatch(readme, /feature\.md/i);
  });

  it("says /feature and /plan come from the pi-workflow package", () => {
    assert.match(
      readme,
      /`\/feature` and `\/plan` come from the pi-workflow package/i,
    );
  });
});

describe("repository .pi/settings.json", () => {
  it("declares a non-empty workflow.testCommand string", (t) => {
    if (skipWithoutRepo(t)) return;
    const settings = JSON.parse(fs.readFileSync(REPO_SETTINGS_JSON, "utf8"));
    assert.equal(typeof settings.workflow, "object");
    assert.ok(settings.workflow !== null, "workflow must be an object");
    assert.equal(
      typeof settings.workflow.testCommand,
      "string",
      "workflow.testCommand must be a string",
    );
    assert.ok(
      settings.workflow.testCommand.trim() !== "",
      "workflow.testCommand must be non-empty",
    );
  });
});

describe("pre-push hook", () => {
  it("exists with an executable mode bit", (t) => {
    if (skipWithoutRepo(t)) return;
    assert.ok(fs.existsSync(PRE_PUSH), "pre-push hook must exist");
    const stat = fs.statSync(PRE_PUSH);
    assert.ok(stat.isFile(), "pre-push must be a regular file");
    assert.ok(
      (stat.mode & 0o111) !== 0,
      `pre-push must have an executable mode bit, got ${(stat.mode & 0o777).toString(8)}`,
    );
  });

  it("invokes the pi-workflow push-gate.ts with node --experimental-strip-types", (t) => {
    if (skipWithoutRepo(t)) return;
    const hook = fs.readFileSync(PRE_PUSH, "utf8");
    assert.match(hook, /push-gate\.ts/);
    assert.match(hook, /\$HOME\/\.pi\/agent\/git\/sellars\/git\/pi-workflow\/bin\/push-gate\.ts/);
    assert.match(hook, /node\s+--experimental-strip-types/);
  });

  it("fails closed when the gate file is absent", (t) => {
    if (skipWithoutRepo(t)) return;
    const hook = fs.readFileSync(PRE_PUSH, "utf8");
    assert.match(hook, /\[\s*!\s*-f\s+"\$gate"\s*\]/);
    assert.match(hook, /refusing to push/i);
    assert.match(hook, /exit 1/);

    // Hermetic execution: copy the hook to a temp dir and point its gate path
    // at a guaranteed-missing temp file. The real installed gate is never
    // touched.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pre-push-test-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const missingGate = path.join(dir, "missing-push-gate.ts");
    assert.ok(!fs.existsSync(missingGate), "fixture gate path must not exist");

    const originalGate = "$HOME/.pi/agent/git/sellars/git/pi-workflow/bin/push-gate.ts";
    assert.ok(hook.includes(originalGate), "hook must contain the known gate path");
    const copy = hook.replaceAll(originalGate, missingGate);
    const copyPath = path.join(dir, "pre-push");
    fs.writeFileSync(copyPath, copy, { mode: 0o755 });

    const result = spawnSync("bash", [copyPath], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.error, undefined, `spawn failed: ${result.error}`);
    assert.notEqual(result.status, 0, "hook must exit non-zero when the gate is missing");
    assert.match(result.stderr, /not found/i);
    assert.match(result.stderr, /refusing to push/i);
  });
});
