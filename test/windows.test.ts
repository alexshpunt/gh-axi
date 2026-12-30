import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test as anyTest, type TestContext } from "node:test";
import { Sandbox } from "./support.ts";

const test = (name: string, run: (t: TestContext) => Promise<void>) =>
  anyTest(name, { skip: process.platform !== "win32" }, run);

test("gh.exe gets each argument without a change", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const args = [
    "release",
    "create",
    'a "b" \\"',
    "one\r\ntwo\nthree",
    "Привет %PATH% & ^",
    "",
    "C:\\x y\\",
  ];
  const { code, stdout } = await box.run(args, { env: { FAKE_GH_EXIT: "7" } });
  assert.equal(
    stdout,
    ["token=token-of-work", ...args.map((arg) => "[" + arg + "]"), ""].join("\n"),
  );
  assert.equal(code, 7);
});

test("a batch file as gh gets the arguments, and it cannot run a command in them", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const folder = path.join(box.directory, "batch & (файлы)");
  await mkdir(folder);
  const script = path.join(folder, "print.mjs");
  await writeFile(script, "console.log(JSON.stringify(process.argv.slice(2)));");
  await writeFile(path.join(folder, "gh.cmd"), '@echo off\r\nnode "%~dp0print.mjs" %*\r\n');
  const env = { PATH: folder + ";" + box.env.PATH };
  const args = [
    "release",
    'a "b" \\"',
    "x & echo %PATH% | more > y ^ !z!",
    "",
    "C:\\x y\\",
    "(Привет)",
  ];
  const result = await box.run(args, { env });
  assert.deepEqual(JSON.parse(result.stdout), args);
  const refused = await box.run(["release", "one\ntwo"], { env });
  assert.equal(refused.code, 1);
  assert.match(refused.stdout, /batch file[^]*line breaks/u);
});

test("processes share one token worker, and it does not keep the output open", async (t) => {
  const box = await Sandbox.create(t);
  const privateKeyPath = await box.app1();
  const login = "helper[bot]";
  const identity = { login, name: login, email: "77+helper@example.com" };
  await box.store.save({
    id: "bot",
    kind: "app",
    appId: 1,
    installationId: 2,
    privateKeyPath,
    identity,
  });
  await box.store.setDefault("bot");
  // A run ends only when all processes with its output have closed it.
  const runs = await Promise.all([1, 2, 3, 4].map(() => box.run(["release", "list"])));
  for (const { stdout } of runs) assert.match(stdout, /^token=token-of-the-app$/mu);
  assert.equal(box.github.requests.filter(({ method }) => method === "POST").length, 1);
});

test("many processes use the saved rate limits at the same time", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  box.github.on("GET", "/user", { body: { login: "ann" } });
  const runs = await Promise.all(Array.from({ length: 12 }, () => box.run(["api", "user"])));
  for (const { code, stdout } of runs) assert.equal(code, 0, stdout);
});

test("the program works in a folder with spaces and Cyrillic letters", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const cwd = await box.checkout("мой проект", "https://github.com/octo/lib.git");
  assert.match((await box.run(["status"], { cwd })).stdout, /repository: octo\/lib/u);
});

test("it tells what is missing", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const listen = await box.run(["ci", "listen"]);
  assert.equal(listen.code, 2);
  assert.match(listen.stdout, /only on Linux/u);
  await rm(path.join(box.directory, "bin"), { recursive: true });
  assert.match((await box.run(["release", "list"])).stdout, /gh is not installed/u);
});
