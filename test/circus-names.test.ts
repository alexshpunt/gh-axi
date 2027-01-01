import assert from "node:assert/strict";
import test from "node:test";
import { withCircusNames } from "../scripts/circus-names.ts";

test("the commands in the texts get the names of circus", () => {
  assert.equal(
    withCircusNames("`Run \\`gh-axi run view ${id}\\``"),
    "`Run \\`circus github run view ${id}\\``",
  );
  assert.equal(withCircusNames('"gh-axi: no connection"'), '"circus github: no connection"');
  assert.equal(
    withCircusNames('"usage:\\ngh-axi <command>"'),
    '"usage:\\ncircus github <command>"',
  );
  assert.equal(withCircusNames('{ bin: "gh-axi", kind }'), '{ bin: "circus github", kind }');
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
    assert.equal(withCircusNames(code), code);
});
