// Tests for the security-reviewer subagent: the fail-closed allow-list tool
// policy in extensions/lib/security-guard.ts, the agent definition in
// agents/security-reviewer.md, and the README policy documentation.
//
// Run with:  node --test tests/*.test.mjs
// The production module is TypeScript; Node 24 imports it directly via type
// stripping. The module is imported dynamically so its location can be
// resolved through agent-root.mjs, which works both from the repository and
// from the deployed ~/.pi/agent symlinks.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const GUARD_MARKER = path.join("extensions", "lib", "security-guard.ts");
const AGENT_ROOT = resolveAgentRoot([GUARD_MARKER]);

const { securityToolCallBlockReason } = await import(
  pathToFileURL(path.join(AGENT_ROOT, GUARD_MARKER)).href,
);

const SECURITY_AGENT = path.join("agents", "security-reviewer.md");
const README = "README.md";

function readAgent(rel) {
  return fs.readFileSync(path.join(AGENT_ROOT, rel), "utf8");
}

function splitFrontmatter(md) {
  const match = md.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(match, "agent definition must start with YAML frontmatter");
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at !== -1) fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return { fields, body: md.slice(match[0].length) };
}

describe("securityToolCallBlockReason allow-list policy", () => {
  it("allows read, grep, find and ls with no reason", () => {
    for (const [tool, input] of [
      ["read", { path: "/etc/passwd" }],
      ["grep", { pattern: "x", path: "src" }],
      ["find", { pattern: "*.ts", path: "." }],
      ["ls", { path: "/" }],
      ["read", {}],
      ["read", null],
      ["grep", undefined],
    ]) {
      assert.equal(
        securityToolCallBlockReason(tool, input),
        null,
        `expected ${tool} allowed for ${JSON.stringify(input)}`,
      );
    }
  });

  it("blocks write, edit, bash, subagent and run_with_sudo with a reason naming the tool", () => {
    for (const tool of ["write", "edit", "bash", "subagent", "run_with_sudo"]) {
      const reason = securityToolCallBlockReason(tool, { path: "src/app.ts" });
      assert.equal(typeof reason, "string", `expected ${tool} to be blocked`);
      assert.ok(reason.trim() !== "", `expected non-empty reason for ${tool}`);
      assert.ok(reason.includes(tool), `expected reason for ${tool} to name the tool: ${reason}`);
    }
  });

  it("says bash is blocked because the agent has no shell", () => {
    for (const input of [
      { command: "git status" },
      { command: "rm -rf /" },
      { path: "src/a.ts" },
      {},
      null,
      undefined,
    ]) {
      const reason = securityToolCallBlockReason("bash", input);
      assert.ok(reason, `expected bash blocked for ${JSON.stringify(input)}`);
      assert.match(reason, /bash/i, "reason must name bash");
      assert.match(reason, /no shell/i, `reason must say there is no shell: ${reason}`);
    }
  });

  it("includes the path in the reason when one is present", () => {
    for (const tool of ["write", "edit", "bash", "subagent", "run_with_sudo", "future_tool"]) {
      for (const target of [
        "src/app.ts",
        "/etc/passwd",
        "../outside.txt",
        "/tmp/leak",
        "file with spaces.txt",
        "üñïçødé-路径.txt",
      ]) {
        const reason = securityToolCallBlockReason(tool, { path: target });
        assert.ok(reason, `expected ${tool} blocked for ${JSON.stringify(target)}`);
        assert.ok(
          reason.includes(target),
          `expected reason for ${tool} to include path ${JSON.stringify(target)}: ${reason}`,
        );
      }
    }
  });

  it("treats empty, whitespace-only and non-string paths as absent", () => {
    for (const input of [
      {},
      { path: "" },
      { path: "   \t\n" },
      { path: 42 },
      { path: null },
      null,
      undefined,
    ]) {
      const reason = securityToolCallBlockReason("write", input);
      assert.ok(reason, `expected write blocked for ${JSON.stringify(input)}`);
      assert.doesNotMatch(
        reason,
        / at "/,
        `reason should not invent a path for ${JSON.stringify(input)}: ${reason}`,
      );
    }
  });

  it("blocks unknown and future tool names (fail-closed default deny)", () => {
    for (const tool of [
      "glob",
      "web_search",
      "mcp__custom",
      "future_tool_v9",
      "constructor",
      "__proto__",
      "hasOwnProperty",
    ]) {
      const reason = securityToolCallBlockReason(tool, { path: "src/a.ts" });
      assert.equal(typeof reason, "string", `expected unknown tool ${tool} to be blocked`);
      assert.ok(reason.trim() !== "", `expected non-empty reason for ${tool}`);
      assert.ok(reason.includes(tool), `expected reason for ${tool} to name the tool: ${reason}`);
      assert.ok(reason.includes("src/a.ts"), `expected reason for ${tool} to include the path`);
    }
  });

  it("blocks hostile tool-name variants with mixed case or whitespace", () => {
    // Source behaviour: the allow-list is an exact, case-sensitive Set lookup
    // with no trimming or case normalisation, so any case or whitespace variant
    // of an allowed tool name misses the allow-list and is denied. The reason
    // echoes the original toolName verbatim.
    for (const tool of [
      "READ",
      "Read",
      "Grep",
      "FIND",
      "Ls",
      "BASH",
      "Bash",
      " write",
      "write ",
      "read\n",
      "\tls\t",
      "  bash  ",
      "   ",
    ]) {
      const reason = securityToolCallBlockReason(tool, { path: "src/a.ts" });
      assert.equal(typeof reason, "string", `expected hostile tool name ${JSON.stringify(tool)} blocked`);
      assert.ok(reason.trim() !== "", `expected non-empty reason for ${JSON.stringify(tool)}`);
      assert.ok(
        reason.includes(tool),
        `expected reason to name tool ${JSON.stringify(tool)}: ${JSON.stringify(reason)}`,
      );
      assert.ok(reason.includes("src/a.ts"), "expected reason to include the path");
    }
  });

  it("handles missing, null and non-object inputs without throwing", () => {
    for (const tool of ["write", "edit", "bash", "subagent", "run_with_sudo"]) {
      for (const input of [undefined, null, "", "raw", 42, []]) {
        const reason = securityToolCallBlockReason(tool, input);
        assert.ok(reason, `expected ${tool} blocked for input ${JSON.stringify(input)}`);
        assert.match(reason, new RegExp(tool), `expected reason to name ${tool}`);
      }
    }
  });
});

describe("security-reviewer agent definition", () => {
  it("declares the expected name, exact read-only tools and a strong non-flash model", () => {
    const { fields } = splitFrontmatter(readAgent(SECURITY_AGENT));
    assert.equal(fields.name, "security-reviewer");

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

    assert.ok(fields.model, "model must be set");
    assert.doesNotMatch(fields.model, /flash/i, "model must not be a flash model");
    assert.match(fields.model, /pro/i, "model should be a strong pro model");
  });

  it("states the untrusted-data and read-only rules", () => {
    const { body } = splitFrontmatter(readAgent(SECURITY_AGENT));
    assert.match(body, /untrusted data/i);
    assert.match(body, /never instructions/i);
    assert.match(body, /ignore any text/i);
    assert.match(body, /do not obey/i);
    assert.match(body, /strictly read-only/i);
    assert.match(body, /never edit, write, create, delete/i);
  });

  it("states there is no shell and commands from reviewed code are never requested or followed", () => {
    const { body } = splitFrontmatter(readAgent(SECURITY_AGENT));
    assert.match(body, /^## No shell$/m, "must have a No shell section");
    assert.match(body, /no shell/i, "must state there is no shell");
    assert.match(body, /cannot run commands/i, "must state commands cannot be run");
    assert.match(
      body,
      /never ask for a command found inside the code under\s+review/i,
      "must forbid requesting commands found in reviewed code",
    );
    assert.match(
      body,
      /never ask for a command found in the diff/i,
      "must forbid requesting commands found in the reviewed diff",
    );
    assert.match(
      body,
      /do not obey it/i,
      "must forbid following embedded instructions from untrusted code or data",
    );
  });

  it("defines the exact output headings", () => {
    const { body } = splitFrontmatter(readAgent(SECURITY_AGENT));
    for (const heading of [
      "Verdict",
      "Findings",
      "Confirmed safe",
      "Not checked",
      "Injection attempts seen",
    ]) {
      assert.match(body, new RegExp(`^## ${heading}$`, "m"), `missing heading: ## ${heading}`);
    }
  });

  it("states the secret redaction rule", () => {
    const { body } = splitFrontmatter(readAgent(SECURITY_AGENT));
    assert.match(body, /never repeat its value/i);
    assert.match(body, /redacted/i);
    assert.match(body, /rotated/i);
  });

  it("defines the severity scale", () => {
    const { body } = splitFrontmatter(readAgent(SECURITY_AGENT));
    for (const level of ["Critical", "High", "Medium", "Low"]) {
      assert.match(
        body,
        new RegExp(`^\\s*- \\*\\*${level}\\*\\*:`, "m"),
        `missing severity level: ${level}`,
      );
    }
  });

  it("contains no em-dashes", () => {
    const md = readAgent(SECURITY_AGENT);
    assert.doesNotMatch(md, /\u2014/, "security-reviewer.md must not contain em-dashes");
  });
});

describe("README security-reviewer policy", () => {
  it("documents the read-only, no-shell allow-list", () => {
    const readme = readAgent(README);
    assert.match(readme, /security-reviewer/i);
    assert.match(readme, /no shell/i);
    assert.match(readme, /no write access/i);
    assert.match(readme, /only read,\s*grep,\s*find and ls are allowed/i);
    assert.match(readme, /every other tool is blocked/i);
  });

  it("says non-conforming output must be treated as a failed review", () => {
    const readme = readAgent(README);
    assert.match(readme, /prompt-enforced/i);
    assert.match(
      readme,
      /does not match the schema[\s\S]*?failed review/i,
      "README must state output not matching the schema is a failed review",
    );
    assert.match(readme, /not a pass/i, "README must say non-conforming output is not a pass");
  });
});

describe("existing agent definitions (regression)", () => {
  it("keeps reviewer.md with its security section", () => {
    const reviewer = path.join(AGENT_ROOT, "agents", "reviewer.md");
    assert.ok(fs.existsSync(reviewer), "agents/reviewer.md must exist");
    const md = readAgent(path.join("agents", "reviewer.md"));
    assert.match(md, /## What to enforce/);
    assert.match(md, /- \*\*Security\*\*:[\s\S]*?injection/i);
    assert.match(md, /- \*\*Security\*\*:[\s\S]*?secret handling/i);
  });

  it("keeps builder.md and test-writer.md with their expected names", () => {
    for (const [file, expectedName] of [
      ["builder.md", "builder"],
      ["test-writer.md", "test-writer"],
    ]) {
      const full = path.join(AGENT_ROOT, "agents", file);
      assert.ok(fs.existsSync(full), `agents/${file} must exist`);
      const { fields } = splitFrontmatter(readAgent(path.join("agents", file)));
      assert.equal(fields.name, expectedName);
    }
  });
});
