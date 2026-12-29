import assert from "node:assert/strict";
import { chmod, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { Sandbox } from "./support.ts";

/** A gate that refuses the word "hidden" and keeps the last question. */
async function boxWithGate(t: TestContext) {
  const box = await Sandbox.create(t);
  await box.account("work");
  const gate = path.join(box.directory, "gate");
  const asked = path.join(box.directory, "asked.json");
  await writeFile(
    gate,
    `#!/bin/sh
printf '%s' "$GH_TOKEN" > '${asked}.token'
cat > '${asked}'
if grep -q hidden '${asked}'; then printf 'Refused word\\nin line 7\\n' >&2; exit 3; fi
`,
  );
  await chmod(gate, 0o755);
  const settings = path.join(box.store.directory, "config.json");
  await writeFile(settings, JSON.stringify({ textGate: gate }));
  box.github.on("POST", "/repos/octo/app/issues/1/comments", { status: 201, body: { id: 5 } });
  const question = async () => JSON.parse(await readFile(asked, "utf8")) as unknown;
  return { box, gate, settings, question, token: () => readFile(`${asked}.token`, "utf8") };
}

test("the text gate stops a command of gh and shows why", async (t) => {
  const { box, question, token } = await boxWithGate(t);
  for (const refused of [
    await box.shell("gh issue comment 1 --body hidden"),
    await box.run(["issue", "comment", "1", "--body", "hidden"]),
  ]) {
    assert.notEqual(refused.code, 0);
    assert.doesNotMatch(refused.stdout, /token=/u);
    assert.match(refused.stdout + refused.stderr, /Refused word\n[^]*in line 7/u);
  }
  const passed = await box.shell("gh issue comment 1 --body open");
  assert.equal(passed.stdout, "token=token-of-work\n[issue]\n[comment]\n[1]\n[--body]\n[open]\n");
  assert.deepEqual(await question(), {
    args: ["issue", "comment", "1", "--body", "open"],
    repository: "octo/app",
  });
  assert.equal(await token(), "token-of-work");
});

test("the text gate sees the standard input, and gh still gets it", async (t) => {
  const { box } = await boxWithGate(t);
  await writeFile(path.join(box.directory, "bin/gh"), "#!/bin/sh\necho sent\ncat\n");
  for (const command of [
    "gh issue comment 1 --body-file -",
    "gh issue comment 1 -F-",
    "gh issue comment 1 --body-file=/dev/stdin",
    "gh api repos/octo/app/issues/1/comments -F body=@-",
  ]) {
    const refused = await box.shell(command, { input: "one\nhidden\n" });
    assert.notEqual(refused.code, 0, command);
    assert.equal(refused.stdout, "", command);
    const passed = await box.shell(command, { input: "one\ntwo\n" });
    assert.equal(passed.stdout, "sent\none\ntwo\n", command);
  }
  // The bytes of a file that is no text stay as they are.
  const bytes = await box.shell("printf '\\377\\0' | gh api x --input - | od -An -tx1");
  assert.match(bytes.stdout, /73 65 6e 74 0a ff 00/u);
});

test("a command that does not name the standard input leaves it to gh", async (t) => {
  const { box, question } = await boxWithGate(t);
  await writeFile(path.join(box.directory, "bin/gh"), "#!/bin/sh\ncat\n");
  const { stdout } = await box.shell("gh secret set NAME", { input: "value" });
  assert.equal(stdout, "value");
  assert.deepEqual(await question(), {
    args: ["secret", "set", "NAME"],
    repository: "octo/app",
  });
});

test("the text gate stops a change that gh-axi makes itself", async (t) => {
  const { box, question } = await boxWithGate(t);
  const send = (text: string) =>
    box.run(["api", "repos/octo/app/issues/1/comments", "-f", `body=${text}`]);
  const refused = await send("hidden");
  assert.notEqual(refused.code, 0);
  assert.match(refused.stdout, /Refused word[^]*in line 7/u);
  assert.equal(box.github.requests.length, 0);
  assert.equal((await send("open")).code, 0);
  assert.deepEqual(await question(), {
    method: "POST",
    url: "https://api.github.com/repos/octo/app/issues/1/comments",
    body: { body: "open" },
  });
});

test("a text gate that is missing or wrong stops everything that changes GitHub", async (t) => {
  const { box, settings } = await boxWithGate(t);
  for (const textGate of ["/missing/gate", "relative/gate", true]) {
    await writeFile(settings, JSON.stringify({ textGate }));
    const command = await box.shell("gh issue comment 1 --body open");
    assert.notEqual(command.code, 0);
    assert.doesNotMatch(command.stdout, /token=/u);
    const request = await box.run(["api", "repos/octo/app/issues/1/comments", "-f", "body=open"]);
    assert.notEqual(request.code, 0);
  }
  assert.equal(box.github.requests.length, 0);
});
