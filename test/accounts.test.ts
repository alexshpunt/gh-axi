import assert from "node:assert/strict";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { decode } from "@toon-format/toon";
import { Sandbox, shims } from "./support.ts";

function activeAccount(stdout: string): unknown {
  return (decode(stdout) as { account: unknown }).account;
}

test("the user adds accounts and selects them for all and for one repository", async (t) => {
  const box = await Sandbox.create(t);
  box.github.on("GET", "/user", ({ token }) =>
    token === "secret-1"
      ? { body: { login: "ann", id: 5, type: "User", name: "Ann", email: null } }
      : { status: 401 },
  );
  const key = await box.app1();

  const token = await box.terminal(
    `${box.command} accounts add token work`,
    "GitHub token",
    "secret-1",
  );
  assert.equal(token.code, 0, token.screen);
  assert.ok(!token.screen.includes("secret-1"));
  assert.equal(activeAccount((await box.run(["status"])).stdout), "work");

  // A second account does not change the selection of the user.
  const app = await box.terminal(`${box.command} accounts add app bot --app-id 1 --key ${key}`);
  assert.equal(app.code, 0, app.screen);
  assert.equal(activeAccount((await box.run(["status"])).stdout), "work");

  assert.equal((await box.terminal(`${box.command} accounts use octo/app bot`)).code, 0);
  assert.equal(activeAccount((await box.run(["status"])).stdout), "bot");
  assert.equal(activeAccount((await box.run(["status", "-R", "octo/other"])).stdout), "work");

  assert.equal((await box.terminal(`${box.command} accounts use octo/app --default`)).code, 0);
  assert.equal((await box.terminal(`${box.command} accounts default bot`)).code, 0);
  assert.equal(activeAccount((await box.run(["status", "-R", "octo/other"])).stdout), "bot");

  assert.equal((await box.terminal(`${box.command} accounts remove work`)).code, 0);
  const secrets = path.join(box.store.directory, "credentials.json");
  assert.ok(!(await readFile(secrets, "utf8")).includes("secret-1"));
  assert.equal((await stat(secrets)).mode & 0o777, 0o600);
});

test("the user logs in with a code in the browser, and the login renews itself", async (t) => {
  const box = await Sandbox.create(t);
  box.github.on("POST", "/login/device/code", {
    body: {
      device_code: "device-1",
      user_code: "ABCD-1234",
      verification_uri: "https://github.com/login/device",
      expires_in: 900,
      interval: 1,
    },
  });
  let logins = 0;
  box.github.on("POST", "/login/oauth/access_token", ({ body }) => {
    logins++;
    if (logins === 1) return { body: { error: "authorization_pending" } };
    assert.equal(body.client_id, "client-1");
    if (logins > 2) assert.equal(body.refresh_token, "refresh-2");
    return {
      body: {
        access_token: `access-${logins}`,
        token_type: "bearer",
        // The first token is at its end at once, so the next command must renew it.
        expires_in: logins === 2 ? 60 : 28_800,
        refresh_token: `refresh-${logins}`,
        refresh_token_expires_in: 100_000,
      },
    };
  });
  box.github.on("GET", "/user", {
    body: { login: "ann", id: 5, type: "User", name: null, email: null },
  });

  const added = await box.terminal(`${box.command} accounts add browser me --client-id client-1`);
  assert.equal(added.code, 0, added.screen);
  assert.ok(added.screen.includes("ABCD-1234"));

  // Several commands at the same time must use the refresh token only once.
  const results = await Promise.all([1, 2, 3].map(() => box.run(["release", "list"])));
  for (const { stdout } of results) assert.match(stdout, /^token=access-3$/mu);
  assert.equal(logins, 3);
});

test("an agent cannot change the account", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  await box.account("other");
  const before = await readFile(path.join(box.store.directory, "accounts.json"), "utf8");
  const changes = [
    ["accounts", "default", "other"],
    ["accounts", "use", "octo/app", "other"],
    ["accounts", "remove", "work"],
    ["accounts", "add", "token", "third"],
  ];
  for (const args of changes) assert.equal((await box.run(args, { input: "x\n" })).code, 2);
  // Some agents run their commands in a terminal, with the shims on PATH.
  const inTerminal = await box.terminal(
    `PATH="${shims}:$PATH" ${box.command} accounts default other`,
  );
  assert.equal(inTerminal.code, 2);
  assert.equal(await readFile(path.join(box.store.directory, "accounts.json"), "utf8"), before);
  const login = await box.shell("gh auth login --with-token", { input: "stolen\n" });
  assert.equal(login.code, 1);
  assert.equal(login.stdout, "");
});

test("a token in the environment does not change the account", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const env = { GH_TOKEN: "personal", GITHUB_TOKEN: "personal", GH_ENTERPRISE_TOKEN: "personal" };
  box.github.on("GET", "/rate_limit", { body: {} });
  await box.run(["api", "rate_limit"], { env });
  assert.deepEqual(
    box.github.requests.map((request) => request.token),
    ["token-of-work"],
  );
  assert.match((await box.shell("gh release list", { env })).stdout, /^token=token-of-work$/mu);
});

test("a failed login never uses another account", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("other");
  const key = await box.app1();
  await box.store.save({
    id: "bot",
    kind: "app",
    appId: 1,
    installationId: 2,
    privateKeyPath: key,
    identity: {
      login: "helper[bot]",
      name: "helper[bot]",
      email: "77+helper[bot]@users.noreply.github.com",
    },
  });
  await box.store.setDefault("bot");
  box.github.on("POST", "/app/installations/2/access_tokens", {
    status: 401,
    body: { message: "Bad credentials" },
  });
  // The user has an own login for Git, which must stay unused.
  await writeFile(
    path.join(box.directory, "home/.gitconfig"),
    '[credential]\n\thelper = "!f() { echo username=human; echo password=personal; }; f"\n',
  );

  for (const args of [["pr"], ["run"], ["api", "user"], ["release", "list"]]) {
    const result = await box.run(args);
    assert.equal(result.code, 1);
    assert.ok(!result.stdout.includes("token="));
    assert.match(result.stdout, /GitHub authorization API 401/u);
  }
  const url = "protocol=https\nhost=github.com\npath=octo/app.git\n\n";
  const git = await box.shell("git credential fill", { input: url });
  assert.notEqual(git.code, 0);
  assert.equal(git.stdout, "");
  assert.ok(box.github.requests.every((request) => request.token !== "token-of-other"));
});

/** What the token worker of this sandbox has in its environment. */
async function workerEnvironment(box: Sandbox): Promise<string[]> {
  for (const id of (await readdir("/proc")).filter((name) => /^\d+$/u.test(name))) {
    // A process can end between the two reads.
    const command = await readFile(`/proc/${id}/cmdline`, "utf8").catch(() => "");
    if (command.includes("worker/server.js") && command.includes(box.directory))
      return (await readFile(`/proc/${id}/environ`, "utf8")).split("\0");
  }
  throw new Error("No token worker runs");
}

test("the token worker does not belong to the terminal that started it", async (t) => {
  const box = await Sandbox.create(t);
  const identity = { login: "helper[bot]", name: "helper[bot]", email: "77+helper@example.com" };
  const privateKeyPath = await box.app1();
  await box.store.save({
    id: "bot",
    kind: "app",
    appId: 1,
    installationId: 2,
    privateKeyPath,
    identity,
  });
  await box.store.setDefault("bot");
  const env = { HC_SCOPE: "scope", HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/run/core.sock" };
  assert.equal((await box.run(["release", "list"], { env })).code, 0);
  const marks = (await workerEnvironment(box)).filter((entry) => entry.startsWith("HC_"));
  assert.deepEqual(marks, []);
});

test("without a selected account every command fails", async (t) => {
  const box = await Sandbox.create(t);
  const env = { GH_TOKEN: "personal" };
  for (const args of [["status"], ["pr"], ["release", "list"]])
    assert.equal((await box.run(args, { env })).code, 1);
  assert.equal((await box.shell("gh release list", { env })).code, 1);
  assert.equal((await box.shell("git status", { env })).code, 1);
  assert.equal(box.github.requests.length, 0);
});
