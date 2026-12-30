import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test as anyTest, type TestContext } from "node:test";
import { Sandbox, shims } from "./support.ts";

const programs = path.join(shims, "../windows");

const test = (name: string, run: (t: TestContext) => Promise<void>) =>
  anyTest(name, { skip: process.platform !== "win32" }, run);

const { SystemRoot = "", ProgramFiles = "" } = process.env;
const powershell = path.join(SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
const bash = path.join(ProgramFiles, "Git/bin/bash.exe");
const bashEnv = path.join(shims, "bash-env").replaceAll("\\", "/");
const agentPath = (box: Sandbox) => `${programs};${box.env.PATH}`;

test("git and gh use the account in each shell of an agent", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const gitconfig = path.join(box.directory, "home/.gitconfig");
  await writeFile(gitconfig, "[user]\n\tname = Human\n\temail = human@example.com\n");
  const author = () =>
    execFileSync("git", ["log", "-1", "--format=%an <%ae>|%B"], {
      cwd: box.app,
      encoding: "utf8",
    }).trim();
  const env = { PATH: agentPath(box) };
  const shells: [string, string[], Record<string, string>][] = [
    [powershell, ["-NoProfile", "-Command"], env],
    [box.env.ComSpec ?? "", ["/d", "/c"], env],
    // Git Bash puts its own git first on PATH, so only BASH_ENV helps.
    [bash, ["-c"], { ...env, BASH_ENV: bashEnv }],
    [bash, ["-lc"], { ...env, BASH_ENV: bashEnv }],
  ];
  for (const [shell, args, shellEnv] of shells) {
    const inShell = (command: string, more = {}) =>
      box.spawn(shell, [...args, command], { env: { ...shellEnv, ...more } });
    const name = path.basename(shell);
    const commit = await inShell("git commit -q --allow-empty -m Agent");
    assert.equal(commit.code, 0, name + commit.stderr);
    assert.equal(author(), "Name of work <work@example.com>|Agent", name);
    const list = await inShell("gh release list -R octo/app", { FAKE_GH_EXIT: "0" });
    assert.match(list.stdout, /token=token-of-work\r?\n\[release\]/u, name + list.stderr);
    const status = await inShell(`node "${path.join(shims, "../dist/bin.js")}" status`);
    assert.match(status.stdout, /git and gh in this shell use this account/u, name);
  }
  // A PowerShell below Git Bash gets its PATH.
  const nested = await box.spawn(
    bash,
    ["-c", "powershell.exe -NoProfile -Command '(Get-Command git).Source'"],
    { env: { PATH: `${box.env.PATH};${path.dirname(powershell)}`, BASH_ENV: bashEnv } },
  );
  assert.equal(nested.stdout.trim(), path.join(programs, "git.exe"), nested.stderr);
  // A PowerShell below Git Bash gets its PATH.
  const nested = await box.spawn(
    bash,
    ["-c", "powershell.exe -NoProfile -Command '(Get-Command git).Source'"],
    { env: { PATH: `${box.env.PATH};${path.dirname(powershell)}`, BASH_ENV: bashEnv } },
  );
  assert.equal(nested.stdout.trim(), path.join(shims, "git.exe"), nested.stderr);
  // The shell of the user has no shims.
  await box.spawn("git", ["commit", "-q", "--allow-empty", "-m", "User"]);
  assert.equal(author(), "Human <human@example.com>|User");
});

test("the programs keep each argument, the input and the exit code", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const env = { PATH: agentPath(box), FAKE_GH_EXIT: "7" };
  const args = ["release", 'a "b" \\"', "one\r\ntwo", "Привет %PATH% & ^ | >", "", "C:\\x y\\"];
  const gh = await box.spawn(path.join(programs, "gh.exe"), args, { env });
  assert.equal(
    gh.stdout,
    ["token=token-of-work", ...args.map((arg) => `[${arg}]`), ""].join("\n"),
    gh.stderr,
  );
  assert.equal(gh.code, 7);
  const input = 'Сообщение\n\nwith "quotes"\n';
  const commit = ["commit", "-q", "--allow-empty", "-F", "-"];
  assert.equal((await box.spawn(path.join(programs, "git.exe"), commit, { env, input })).code, 0);
  assert.equal((await box.spawn("git", ["log", "-1", "--format=%B"])).stdout.trim(), input.trim());
});

test("git gets the login of the account, and gh asks the text gate", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const env = { PATH: agentPath(box) };
  const login = await box.spawn(path.join(programs, "git.exe"), ["credential", "fill"], {
    env,
    input: "url=https://github.com/octo/app.git\n\n",
  });
  assert.match(login.stdout, /^password=token-of-work$/mu, login.stderr);

  const gate = path.join(box.directory, "gate.cmd");
  await writeFile(gate, "@echo A private name 1>&2\r\n@exit /b 1\r\n");
  await mkdir(box.store.directory, { recursive: true });
  const settings = path.join(box.store.directory, "config.json");
  await writeFile(settings, JSON.stringify({ textGate: gate }));
  const refused = await box.spawn(path.join(programs, "gh.exe"), ["issue", "create"], { env });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /A private name/u);
  assert.equal(refused.stdout, "");
});

test("the shells of Pi have the shims", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const extension = new URL("../pi/index.ts", import.meta.url).href;
  const script = `
    const { default: load } = await import(${JSON.stringify(extension)});
    load();
    const { spawnSync } = await import("node:child_process");
    for (const [shell, ...args] of ${JSON.stringify([
      [bash, "-c", "command -v git"],
      [powershell, "-NoProfile", "-Command", "(Get-Command git).Source"],
    ])}) console.log(spawnSync(shell, args, { encoding: "utf8" }).stdout.trim());
  `;
  const result = await box.spawn(process.execPath, ["--input-type=module", "-e", script]);
  const [inBash, inPowerShell] = result.stdout.trim().split("\n");
  assert.match(inBash ?? "", /^\/[a-z]\/.*\/windows\/git$/u, result.stderr);
  assert.equal(inPowerShell, path.join(programs, "git.exe"));
});
