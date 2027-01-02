// Tests for the reviewer test-command validator's Nix wrapper support.
//
// Covers accepted `nix develop`, `nix shell` and `nix-shell` wrapper shapes,
// quote-aware matching, every rejection rule for the wrapper grammar, and the
// existing safe inner runner shapes enforced through the wrapper.
//
// Run with:  node --test --experimental-strip-types tests/*.test.mjs
// The production modules are TypeScript; they are imported dynamically through
// agent-root.mjs so this works from both the repository and the deployed
// ~/.pi/agent store symlinks.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveAgentRoot } from "./agent-root.mjs";

const MARKER = path.join("extensions", "lib", "reviewer-test-command.ts");
const WRAPPER_MARKER = path.join("extensions", "lib", "reviewer-nix-test-wrapper.ts");
const AGENT_ROOT = resolveAgentRoot([MARKER, WRAPPER_MARKER]);

const {
  matchesTestCommand,
  normalizeWhitespace,
  validateTestCommandShape,
} = await import(pathToFileURL(path.join(AGENT_ROOT, MARKER)).href);
const { splitCommandWords } = await import(
  pathToFileURL(path.join(AGENT_ROOT, WRAPPER_MARKER)).href
);

function assertAccepted(command, label = command) {
  const error = validateTestCommandShape(command);
  assert.equal(error, null, `${label}: expected accepted, got: ${error}`);
}

function assertRejected(command, pattern, label = command) {
  const error = validateTestCommandShape(command);
  assert.equal(typeof error, "string", `${label}: expected a validation error`);
  assert.ok(error.trim() !== "", `${label}: expected a non-empty error message`);
  if (pattern) {
    assert.match(error, pattern, `${label}: unexpected error: ${error}`);
  }
  return error;
}

function wrapDevelop(inner) {
  return `nix develop .#ci --command ${inner}`;
}

function wrapShell(inner) {
  return `nix-shell --run ${JSON.stringify(inner)}`;
}

describe("splitCommandWords quote-aware splitting", () => {
  it("splits plain words, collapses whitespace and preserves quoted spaces", () => {
    assert.deepEqual(splitCommandWords("nix  develop\t.#ci --command npm test"), [
      "nix", "develop", ".#ci", "--command", "npm", "test",
    ]);
    assert.deepEqual(splitCommandWords('nix-shell --run "pytest -q"'), [
      "nix-shell", "--run", "pytest -q",
    ]);
    assert.deepEqual(splitCommandWords("nix-shell --run 'pytest -q'"), [
      "nix-shell", "--run", "pytest -q",
    ]);
    assert.deepEqual(splitCommandWords('node --test tests/üñïçødé.test.mjs'), [
      "node", "--test", "tests/üñïçødé.test.mjs",
    ]);
  });

  it("handles escaped characters and empty quoted words", () => {
    assert.deepEqual(splitCommandWords('nix-shell --run "pytest -k \\"foo bar\\""'), [
      "nix-shell", "--run", 'pytest -k "foo bar"',
    ]);
    assert.deepEqual(splitCommandWords("nix-shell --run 'pytest -q'"), [
      "nix-shell", "--run", "pytest -q",
    ]);
    assert.deepEqual(splitCommandWords('a "" b'), ["a", "", "b"]);
    assert.deepEqual(splitCommandWords("   "), []);
  });

  it("returns null for unterminated quotes and dangling escapes", () => {
    for (const command of [
      'nix-shell --run "pytest -q',
      "nix-shell --run 'pytest -q",
      "nix-shell --run pytest -q \\",
    ]) {
      assert.equal(splitCommandWords(command), null, `expected null for ${JSON.stringify(command)}`);
    }
  });
});

describe("validateTestCommandShape accepted Nix wrapper shapes", () => {
  it("accepts nix develop wrapper shapes with zero or one flake reference", () => {
    for (const command of [
      "nix develop --command npm test",
      "nix develop . --command npm test",
      "nix develop .#dev --command pnpm run test",
      "nix develop .#dev -c yarn test",
      "nix develop path:.#ci --command make test",
      "nix develop .#ci --command node --test tests/x.test.mjs",
    ]) {
      assertAccepted(command);
    }
  });

  it("accepts nix shell wrapper shapes with one or more references", () => {
    for (const command of [
      "nix shell nixpkgs#nodejs --command npm test",
      "nix shell nixpkgs#nodejs -c pytest -q",
      "nix shell nixpkgs#nodejs nixpkgs#python3 --command node --test tests/x.test.mjs",
      "nix shell git+https://example.com/repo#pkg --command npm test",
      "nix shell github:owner/repo#pkg --command cargo test",
    ]) {
      assertAccepted(command);
    }
  });

  it("accepts nix-shell wrapper shapes with packages, pure and attr options", () => {
    for (const command of [
      "nix-shell --run \"pytest -q\"",
      "nix-shell --run 'pytest -q'",
      "nix-shell --command \"npm test\"",
      "nix-shell --command 'npm test'",
      "nix-shell --run pytest -q",
      "nix-shell --command npm test",
      "nix-shell --pure --run \"pytest -q\"",
      "nix-shell -p python3 --run \"pytest -q\"",
      "nix-shell -p python3 pytest --command pytest -q",
      "nix-shell --packages nodejs python3 --run \"npm test\"",
      "nix-shell -p nodejs --pure --run \"npm test\"",
      "nix-shell --pure -p nodejs --run \"npm test\"",
      "nix-shell -A ci --run \"make test\"",
      "nix-shell --attr packages.ci --command \"just test\"",
      "nix-shell -A packages.ci --pure --run \"pytest -q\"",
      "nix-shell --run \"node --test tests/*.test.mjs\"",
      "nix-shell --run \"node --test --experimental-strip-types home/files/agent/tests/*.test.mjs\"",
    ]) {
      assertAccepted(command);
    }
  });

  it("accepts quoted inner commands with internal quotes and escapes", () => {
    assertAccepted('nix-shell --run "pytest -k \'foo bar\' -q"');
    assertAccepted('nix-shell --run "pytest -k \\"foo bar\\""');
    assertAccepted('nix develop .#ci --command "node --test tests/üñïçødé.test.mjs"');
  });
});

describe("validateTestCommandShape Nix wrapper rejection rules", () => {
  it("refuses shell metacharacters before wrapper parsing, even inside quotes", () => {
    const commands = [
      'nix-shell --run "pytest -q; rm -rf ."',
      "nix develop .#ci --command npm test && rm -rf .",
      "nix shell nixpkgs#nodejs --command npm test | tee out.txt",
      'nix-shell --run "pytest `id`"',
      'nix-shell --run "pytest $(id)"',
      'nix-shell --run "pytest -q > out.txt"',
      'nix-shell --run "pytest -q < in.txt"',
      'nix-shell --run "pytest -q &"',
      'nix-shell --run "pytest -q"\nrm -rf .',
      'nix-shell --run "pytest -q"\rrm -rf .',
      '(nix-shell --run "pytest -q")',
      'nix-shell --run "pytest -q (x)"',
    ];
    for (const command of commands) {
      assertRejected(command, /shell metacharacter/, command);
    }
  });

  it("reports metacharacters first even when the wrapper is otherwise malformed", () => {
    for (const command of [
      "nix develop .; --command npm test",
      'nix-shell --bogus --run "pytest -q"; id',
      "nix develop -- ; --command npm test",
    ]) {
      assertRejected(command, /shell metacharacter/, command);
    }
  });

  it("refuses nested Nix wrappers", () => {
    for (const command of [
      'nix develop --command nix-shell --run "pytest -q"',
      "nix develop --command nix develop --command npm test",
      'nix-shell --run "nix develop --command npm test"',
      "nix-shell --run 'nix-shell --run \"pytest -q\"'",
      'nix shell nixpkgs#nodejs --command nix-shell -p nodejs --run "pytest -q"',
    ]) {
      assertRejected(command, /nested Nix wrapper/, command);
    }
  });

  it("refuses unknown nix subcommands and missing wrapper commands", () => {
    for (const command of [
      "nix",
      "nix build --command npm test",
      "nix run nixpkgs#nodejs --command npm test",
      "nix flake show",
      "nix develop",
      "nix develop .#ci npm test",
      "nix shell",
      "nix shell nixpkgs#nodejs npm test",
      "nix-shell",
      "nix-shell -p nodejs",
      "nix-shell --pure",
    ]) {
      assertRejected(command, /nix|--command|--run/i, command);
    }
    assertRejected("nix build --command npm test", /only "nix develop" and "nix shell"/);
    assertRejected("nix-shell -p nodejs", /requires "--run" or "--command"/);
  });

  it("refuses missing inner commands and missing refs/packages/attrs", () => {
    for (const command of [
      "nix develop .#ci --command",
      "nix develop .#ci -c",
      "nix shell nixpkgs#nodejs --command",
      "nix shell nixpkgs#nodejs -c",
      "nix-shell --run",
      "nix-shell --command",
    ]) {
      assertRejected(command, /requires an inner test command/, command);
    }
    for (const command of [
      "nix shell --command npm test",
      "nix shell -c npm test",
    ]) {
      assertRejected(command, /requires at least one flake or installable reference/, command);
    }
    assertRejected(
      "nix develop .#a .#b --command npm test",
      /accepts at most one flake reference/,
    );
    for (const command of [
      "nix-shell -p --run \"pytest -q\"",
      "nix-shell --packages --run \"pytest -q\"",
      "nix-shell -p",
    ]) {
      assertRejected(command, /requires one or more package names/, command);
    }
    for (const command of [
      "nix-shell -A --run \"pytest -q\"",
      "nix-shell --attr",
      "nix-shell -A",
    ]) {
      assertRejected(command, /requires a safe attribute name/, command);
    }
  });

  it("refuses unknown wrapper options and positional options", () => {
    for (const command of [
      "nix develop --impure --command npm test",
      "nix shell --impure nixpkgs#nodejs --command npm test",
      'nix-shell --impure --run "pytest -q"',
      'nix-shell --keep-env --run "pytest -q"',
      'nix-shell nodejs --run "pytest -q"',
      'nix-shell --option foo --run "pytest -q"',
    ]) {
      assertRejected(command, /not allowed/, command);
    }
  });

  it("refuses unsafe flake references", () => {
    const badRefs = [
      ['nix develop "bad ref" --command npm test', /whitespace/],
      ['nix shell "bad ref" --command npm test', /whitespace/],
      ['nix shell nixpkgs#nodejs "bad ref" --command npm test', /whitespace/],
      ["nix develop .#bad% --command npm test", /not a safe token/],
      ["nix develop .#bad* --command npm test", /not a safe token/],
      ["nix develop .#bad? --command npm test", /not a safe token/],
      ["nix shell nixpkgs#nodejs bad~pkg --command npm test", /not a safe token/],
      ["nix develop .#a,b --command npm test", /not a safe token/],
      ["nix develop .#café --command npm test", /not a safe token/],
      ["nix develop ../evil --command npm test", /\.\./],
      ["nix develop .#.. --command npm test", /\.\./],
      ["nix shell nixpkgs#nodejs ../evil --command npm test", /\.\./],
      ["nix develop --flake .#ci --command npm test", /not allowed|must not start/],
      ['nix develop "-evil" --command npm test', /not allowed|must not start/],
      ["nix shell -evil --command npm test", /not allowed|must not start/],
      ["nix shell nixpkgs#nodejs -evil --command npm test", /not allowed|must not start/],
    ];
    for (const [command, pattern] of badRefs) {
      assertRejected(command, pattern, command);
    }
  });

  it("refuses unsafe package names and attribute names", () => {
    const badPackages = [
      ['nix-shell -p "bad pkg" --run "pytest -q"', /whitespace/],
      ['nix-shell --packages nodejs "../evil" --run "pytest -q"', /\.\./],
      ['nix-shell -p "pkg*" --run "pytest -q"', /not a safe token/],
      ['nix-shell -p "café" --run "pytest -q"', /not a safe token/],
      ['nix-shell -p -evil --run "pytest -q"', /package|not allowed/],
      ['nix-shell -p "" --run "pytest -q"', /package/],
    ];
    for (const [command, pattern] of badPackages) {
      assertRejected(command, pattern, command);
    }

    const badAttrs = [
      ['nix-shell -A "bad attr" --run "pytest -q"', /whitespace/],
      ['nix-shell --attr ../escape --run "pytest -q"', /\.\./],
      ['nix-shell -A "attr*" --run "pytest -q"', /not a safe token/],
      ['nix-shell --attr café --run "pytest -q"', /not a safe token/],
      ['nix-shell -A -evil --run "pytest -q"', /attribute/],
      ["nix-shell -A", /attribute/],
      ["nix-shell --attr", /attribute/],
    ];
    for (const [command, pattern] of badAttrs) {
      assertRejected(command, pattern, command);
    }
  });

  it("refuses the -- separator in outer wrappers and inner commands", () => {
    for (const command of [
      "nix develop .#ci -- --command npm test",
      "nix develop .#ci --command npm test --",
      "nix shell nixpkgs#nodejs -- --command npm test",
      "nix shell nixpkgs#nodejs --command npm test -- --watch",
      'nix-shell -- --run "pytest -q"',
      'nix-shell --run -- "pytest -q"',
      'nix-shell --run "pytest -- tests"',
      'nix-shell --run "node --test -- tests/x.test.mjs"',
      'nix-shell --run "npm test -- --watch"',
      'nix-shell -p nodejs -- --run "pytest -q"',
    ]) {
      assertRejected(command, /"--" separator/, command);
    }
  });

  it("refuses unterminated quotes and dangling escapes", () => {
    for (const command of [
      'nix-shell --run "pytest -q',
      "nix-shell --run 'pytest -q",
      "nix develop .#ci --command npm test \\",
    ]) {
      assertRejected(command, /unterminated quote or escape/, command);
    }
  });

  it("refuses empty, whitespace-only and unknown-runner wrappers", () => {
    for (const command of ["", "   ", "\t"]) {
      assertRejected(command, /empty/);
    }
    assertRejected("frobnicate --test", /not a known test runner/);
  });

  it("refuses wrappers whose inner command is not a safe runner shape", () => {
    for (const command of [
      'nix develop --command frobnicate --test',
      'nix-shell --run "evil --test"',
      'nix-shell --run "npm install"',
      'nix-shell --run "node evil.js"',
      'nix develop .#ci --command rm -rf /',
      'nix-shell --run "make deploy"',
      'nix-shell --run "pytest --junitxml out.xml"',
      'nix shell nixpkgs#nodejs --command "python -m unittest"',
    ]) {
      assertRejected(command, /inner command is invalid/, command);
    }
  });
});

describe("validateTestCommandShape inner runner grammar through wrappers", () => {
  it("accepts package manager runner shapes inside wrappers", () => {
    for (const inner of [
      "npm test",
      "npm t",
      "npm run test",
      "npm run tests",
      "npm run typecheck",
      "npm run lint",
      "npm run check",
      "npm run verify",
      "pnpm test",
      "pnpm run test",
      "pnpm run lint",
      "yarn test",
      "yarn run test",
      "yarn run typecheck",
    ]) {
      assertAccepted(wrapDevelop(inner), `develop inner ${JSON.stringify(inner)}`);
      assertAccepted(wrapShell(inner), `nix-shell inner ${JSON.stringify(inner)}`);
    }
  });

  it("rejects package manager bypasses inside wrappers", () => {
    for (const inner of [
      "npm install",
      "npm ci",
      "npm i",
      "npm run build",
      "npm run deploy",
      "npm run",
      "npm test extra",
      "pnpm add left-pad",
      "pnpm dlx evil",
      "pnpm install",
      "yarn add react",
      "yarn install",
    ]) {
      assertRejected(wrapDevelop(inner), /inner command is invalid/, `develop inner ${JSON.stringify(inner)}`);
      assertRejected(wrapShell(inner), /inner command is invalid/, `nix-shell inner ${JSON.stringify(inner)}`);
    }
  });

  it("accepts node runner shapes inside wrappers", () => {
    for (const inner of [
      "node --test tests/x.test.mjs",
      "node --test --experimental-strip-types home/files/agent/tests/*.test.mjs",
      "node --test tests/üñïçødé.test.mjs",
    ]) {
      assertAccepted(wrapDevelop(inner), `develop inner ${JSON.stringify(inner)}`);
      assertAccepted(wrapShell(inner), `nix-shell inner ${JSON.stringify(inner)}`);
    }
  });

  it("rejects node bypasses inside wrappers", () => {
    for (const inner of [
      "node evil.js",
      "node -e 1",
      "node --eval 1",
      "node --print 1",
      "node --test script.js",
      "node --test src/foo.js",
      "node --test ../tests/x.test.mjs",
    ]) {
      assertRejected(wrapDevelop(inner), /inner command is invalid/, `develop inner ${JSON.stringify(inner)}`);
      assertRejected(wrapShell(inner), /inner command is invalid/, `nix-shell inner ${JSON.stringify(inner)}`);
    }
  });

  it("accepts npx runner shapes inside wrappers", () => {
    for (const inner of [
      "npx vitest",
      "npx jest",
      "npx mocha",
      "npx ava",
      "npx tsc",
      "npx eslint",
      "npx prettier",
    ]) {
      assertAccepted(wrapDevelop(inner), `develop inner ${JSON.stringify(inner)}`);
      assertAccepted(wrapShell(inner), `nix-shell inner ${JSON.stringify(inner)}`);
    }
  });

  it("rejects npx bypasses inside wrappers", () => {
    for (const inner of [
      "npx evil-package",
      "npx -p vitest evil",
      "npx vitest --fix",
      "npx vitest --write",
      "npx tsc -p tsconfig.json",
    ]) {
      assertRejected(wrapDevelop(inner), /inner command is invalid/, `develop inner ${JSON.stringify(inner)}`);
      assertRejected(wrapShell(inner), /inner command is invalid/, `nix-shell inner ${JSON.stringify(inner)}`);
    }
  });

  it("accepts pytest and python -m pytest runner shapes inside wrappers", () => {
    for (const inner of [
      "pytest",
      "pytest -q",
      "pytest -v -x",
      "pytest tests/test_x.py",
      "pytest -k pattern",
      'pytest -k "foo bar"',
      "pytest --maxfail 2",
      "pytest -p no:cacheprovider",
      "pytest -c pyproject.toml",
      "pytest --config=pyproject.toml",
      "python -m pytest",
      "python -m pytest -q",
      "python3 -m pytest tests/test_x.py",
    ]) {
      assertAccepted(wrapDevelop(inner), `develop inner ${JSON.stringify(inner)}`);
      assertAccepted(wrapShell(inner), `nix-shell inner ${JSON.stringify(inner)}`);
    }
  });

  it("rejects pytest and python bypasses inside wrappers", () => {
    for (const inner of [
      "pytest --junitxml out.xml",
      "pytest --cache-clear",
      "pytest -p evil",
      "pytest -k",
      "pytest --maxfail x",
      "pytest /etc/passwd",
      "pytest ../tests/test_x.py",
      "pytest -c /etc/pytest.ini",
      "pytest --config=/etc/pytest.ini",
      "python evil.py",
      "python3 -c pass",
      "python -m unittest",
      "python3 -m pytest --junitxml out.xml",
    ]) {
      assertRejected(wrapDevelop(inner), /inner command is invalid/, `develop inner ${JSON.stringify(inner)}`);
      assertRejected(wrapShell(inner), /inner command is invalid/, `nix-shell inner ${JSON.stringify(inner)}`);
    }
  });

  it("accepts make, just, cargo, go and bun runner shapes inside wrappers", () => {
    for (const inner of [
      "make test",
      "make tests",
      "make check",
      "make lint",
      "make typecheck",
      "make verify",
      "just test",
      "just lint",
      "cargo test",
      "go test ./...",
      "bun test",
    ]) {
      assertAccepted(wrapDevelop(inner), `develop inner ${JSON.stringify(inner)}`);
      assertAccepted(wrapShell(inner), `nix-shell inner ${JSON.stringify(inner)}`);
    }
  });

  it("rejects make, just, cargo, go and bun bypasses inside wrappers", () => {
    for (const inner of [
      "make deploy",
      "make clean",
      "make -e test",
      "make test FOO=1",
      "make",
      "make test extra",
      "just deploy",
      "cargo run",
      "cargo test --release",
      "go run .",
      "go test ./foo",
      "go test ./... extra",
      "bun x evil",
      "bun run test",
      "bun install",
    ]) {
      assertRejected(wrapDevelop(inner), /inner command is invalid/, `develop inner ${JSON.stringify(inner)}`);
      assertRejected(wrapShell(inner), /inner command is invalid/, `nix-shell inner ${JSON.stringify(inner)}`);
    }
  });
});

describe("matchesTestCommand quote-aware Nix wrapper matching", () => {
  it("matches quoted Nix wrappers across single and double quote delimiters", () => {
    const configured = normalizeWhitespace('nix-shell --run "pytest -q"');
    for (const actual of [
      'nix-shell --run "pytest -q"',
      "nix-shell --run 'pytest -q'",
      '  nix-shell   --run   "pytest -q"  ',
      "nix-shell --run 'pytest -q' 2>/dev/null",
      'nix-shell --run "pytest -q" 2>&1',
    ]) {
      assert.equal(
        matchesTestCommand(actual, configured),
        true,
        `expected ${JSON.stringify(actual)} to match ${JSON.stringify(configured)}`,
      );
    }
  });

  it("matches single-quoted configurations when invoked with double quotes", () => {
    const configured = normalizeWhitespace("nix-shell --run 'pytest -q'");
    for (const actual of [
      "nix-shell --run 'pytest -q'",
      'nix-shell --run "pytest -q"',
      'nix-shell --run "pytest -q" 2>/dev/null',
    ]) {
      assert.equal(
        matchesTestCommand(actual, configured),
        true,
        `expected ${JSON.stringify(actual)} to match ${JSON.stringify(configured)}`,
      );
    }
  });

  it("matches quoted nix develop and nix shell inner commands across delimiters", () => {
    const develop = normalizeWhitespace(
      'nix develop .#ci --command "node --test tests/*.test.mjs"',
    );
    assert.equal(
      matchesTestCommand("nix develop .#ci --command 'node --test tests/*.test.mjs'", develop),
      true,
    );
    const shell = normalizeWhitespace('nix shell nixpkgs#nodejs --command "npm test"');
    assert.equal(matchesTestCommand("nix shell nixpkgs#nodejs --command 'npm test'", shell), true);
  });

  it("does not match different inner commands, wrappers, extra args or empty config", () => {
    const configured = normalizeWhitespace('nix-shell --run "pytest -q"');
    for (const actual of [
      'nix-shell --run "pytest -x"',
      'nix-shell --run "pytest -q" --extra',
      "nix-shell --run 'pytest -q' extra",
      'nix-shell --command "pytest -q"',
      'nix develop .#ci --command "pytest -q"',
      'nix-shell -p nodejs --run "pytest -q"',
      'nix-shell --run "npm test"',
    ]) {
      assert.equal(
        matchesTestCommand(actual, configured),
        false,
        `expected ${JSON.stringify(actual)} not to match ${JSON.stringify(configured)}`,
      );
    }
    assert.equal(matchesTestCommand('nix-shell --run "pytest -q"', ""), false);
  });
});
