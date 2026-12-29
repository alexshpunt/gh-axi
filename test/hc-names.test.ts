import assert from "node:assert/strict";
import test from "node:test";
import { withHcNames } from "../scripts/hc-names.ts";

test("the commands in the texts get the names of hc", () => {
  assert.equal(
    withHcNames("`Run \\`gh-axi run view ${id}\\``"),
    "`Run \\`hc github run view ${id}\\``",
  );
  assert.equal(withHcNames('"gh-axi: no connection"'), '"hc github: no connection"');
  assert.equal(withHcNames('"usage:\\ngh-axi <command>"'), '"usage:\\nhc github <command>"');
  assert.equal(withHcNames('{ bin: "gh-axi", kind }'), '{ bin: "hc github", kind }');
});

test("paths and names that belong to the code stay", () => {
  for (const code of [
    'join(homedir(), ".config", "gh-axi")',
    '"~/.config/gh-axi cannot be read"',
    "`gh-axi-${uid}`",
    '"git-credential-gh-axi"',
    '".gh-axi-shims"',
    '"https://github.com/octo/gh-axi/releases/gh-axi.tgz"',
  ])
    assert.equal(withHcNames(code), code);
});
