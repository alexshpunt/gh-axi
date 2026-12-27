import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { Sandbox, shims } from "./support.ts";

const author = "git log -1 --format='%an <%ae> %cn <%ce>'";
/** The approval gate for CI reruns of this machine. */
const gate = process.env.GH_AXI_TEST_GATE ?? path.join(process.env.HOME ?? "", ".pi/agent/bin");

test("commits of an agent have the selected account, and those of the user do not", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  await writeFile(
    path.join(box.directory, "home/.gitconfig"),
    "[user]\n\tname = Human\n\temail = human@example.com\n",
  );

  await box.shell("git commit -q --allow-empty -m Agent");
  assert.equal(
    (await box.shell(author)).stdout.trim(),
    "Name of work <work@example.com> Name of work <work@example.com>",
  );
  await box.spawn("git", ["commit", "-q", "--allow-empty", "-m", "User"]);
  assert.equal(
    (await box.shell(author)).stdout.trim(),
    "Human <human@example.com> Human <human@example.com>",
  );
});

test("a login shell of an agent also has the shims", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const env = { BASH_ENV: path.join(import.meta.dirname, "../shims/bash-env") };
  await writeFile(path.join(box.directory, "home/.profile"), "PATH=/usr/bin:$PATH\n");
  const { stdout } = await box.spawn("bash", ["-lc", "command -v git"], { env });
  assert.equal(stdout.trim(), path.resolve(import.meta.dirname, "../shims/git"));
});

test("the shell of an agent has gh-axi without a global install", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const { stdout } = await box.shell("command -v gh-axi");
  assert.equal(stdout.trim(), path.join(shims, "gh-axi"));
  assert.deepEqual(await box.shell("gh-axi status"), await box.shell(`${box.command} status`));
});

test("the shells of Pi work after a reload that replaced pi-clanker", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  // The rerun gate also sets BASH_ENV, and after a reload each of the two files loads the other one.
  const other = path.join(box.directory, "other-bash-env");
  await writeFile(other, `. '${path.join(shims, "bash-env")}'\nOTHER=loaded\n`);
  const clanker = path.join(box.directory, "clanker");
  await mkdir(clanker);
  for (const name of ["git", "gh", "git-credential-clanker"])
    await writeFile(path.join(clanker, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const script = `
    const { default: load } = await import(${JSON.stringify(path.join(shims, "../pi/index.ts"))});
    load();
    const { spawnSync } = await import("node:child_process");
    const shell = spawnSync("bash", ["-c", 'echo $OTHER; command -v git; git --version']);
    process.stdout.write(shell.stdout);
    process.exitCode = shell.status ?? 1;
  `;
  const env = { BASH_ENV: other, PATH: `${clanker}:${box.env.PATH}` };
  const result = await box.spawn(process.execPath, ["--input-type=module", "-e", script], { env });
  assert.equal(result.code, 0, result.stderr);
  const [loaded, git, version] = result.stdout.split("\n");
  assert.deepEqual([loaded, git], ["loaded", path.join(shims, "git")]);
  assert.match(version ?? "", /^git version/u);
});

test("the rerun gate before the shims does not hide them", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const folder = path.join(box.directory, "gate");
  await mkdir(folder);
  await writeFile(path.join(folder, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await writeFile(
    path.join(box.store.directory, "config.json"),
    JSON.stringify({ rerunGate: path.join(folder, "gh") }),
  );
  const inAgent = `PATH="${folder}:${shims}:$PATH" ${box.command}`;
  assert.match(
    (await box.shell(`${inAgent} status`)).stdout,
    /git and gh in this shell use this account/u,
  );
  // An agent can have a terminal, so only the shims tell that it is not the user.
  const change = await box.terminal(`${inAgent} accounts default work`);
  assert.equal(change.code, 2);
  assert.match(change.screen, /Only the user can change GitHub accounts/u);
});

test("a loop with another wrapper of git and gh ends with an error", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const wrappers = path.join(box.directory, "wrappers");
  const calls = path.join(box.directory, "calls");
  await mkdir(wrappers);
  for (const name of ["git", "gh"])
    // The limit of calls keeps a failure of this test small.
    await writeFile(
      path.join(wrappers, name),
      `#!/bin/bash\necho >>'${calls}'\n[ "$(wc -l <'${calls}')" -gt 100 ] && exit 99\nexec '${path.join(shims, name)}' "$@"\n`,
      { mode: 0o755 },
    );
  const env = { PATH: `${wrappers}:${box.env.PATH}` };
  for (const command of ["git status", "gh release list -R octo/app"]) {
    const result = await box.shell(command, { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /started itself again and again/u);
  }
});

test("git gets the login of the account that is selected for the repository", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  await box.account("other");
  await box.store.setRepository("octo/lib", "other");
  const fill = async (url: string) => {
    const result = await box.shell(`printf 'url=${url}\\n\\n' | git credential fill`);
    return /^password=(.*)$/mu.exec(result.stdout)?.[1];
  };
  assert.equal(await fill("https://github.com/octo/app.git"), "token-of-work");
  // The folder is a checkout of octo/app, but the push goes to another repository.
  assert.equal(await fill("https://github.com/octo/lib.git"), "token-of-other");
  assert.equal(await fill("https://example.com/octo/app.git"), undefined);
  assert.equal(await fill("https://gist.github.com/0123abcd.git"), "token-of-work");

  // `gh repo clone` and `gh pr checkout` give Git their own login helper in this way.
  const helper = "!f() { echo username=human; echo password=personal; }; f";
  const options = `-c credential.helper= -c 'credential.https://github.com.helper=${helper}'`;
  const url = "printf 'url=https://github.com/octo/app.git\\n\\n'";
  const withHelper = await box.shell(`${url} | git ${options} credential fill`);
  assert.match(withHelper.stdout, /^password=token-of-work$/mu);
  assert.match((await box.shell("git --version")).stdout, /^git version/u);

  const lib = await box.checkout("lib", "git@github.com:octo/lib.git");
  await box.shell("git commit -q --allow-empty -m Agent", { cwd: lib });
  assert.match((await box.shell(author, { cwd: lib })).stdout, /^Name of other/u);
  // The same from a different folder.
  assert.match(
    (await box.shell(`${author.replace("git", "git -C ../lib")}`)).stdout,
    /^Name of other/u,
  );
  // SSH would use the key of the user.
  const remote = await box.shell("git remote get-url origin", { cwd: lib });
  assert.equal(remote.stdout.trim(), "https://github.com/octo/lib.git");
});

test("an App account gives its token to git and gh", async (t) => {
  const box = await Sandbox.create(t);
  const privateKeyPath = await box.app1();
  await box.store.save({
    id: "bot",
    kind: "app",
    appId: 1,
    installationId: 2,
    privateKeyPath,
    identity: {
      login: "helper[bot]",
      name: "helper[bot]",
      email: "77+helper[bot]@users.noreply.github.com",
    },
  });
  await box.store.setDefault("bot");
  const results = await Promise.all([1, 2, 3].map(() => box.shell("gh release list")));
  for (const { stdout } of results) assert.match(stdout, /^token=token-of-the-app$/mu);
  // All processes share one token.
  assert.equal(box.github.requests.filter((request) => request.method === "POST").length, 1);
});

test("other commands go to gh with the same arguments, exit code and account", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  await box.account("other");
  await box.store.setRepository("octo/lib", "other");
  const args = ["release", "create", "v1 beta", "--notes", "", "--title", 'a "b" $c'];
  const expected = `token=token-of-work\n${args.map((arg) => `[${arg}]\n`).join("")}`;
  const env = { FAKE_GH_EXIT: "7" };
  const direct = await box.run(args, { env });
  assert.deepEqual([direct.code, direct.stdout], [7, expected]);
  const shim = await box.shell(`gh release create 'v1 beta' --notes '' --title 'a "b" $c'`, {
    env,
  });
  assert.deepEqual([shim.code, shim.stdout], [7, expected]);
  // An own command gives all its arguments to gh when it does not know a flag.
  const unknown = await box.run(["pr", "view", "5", "--json", "title"], { env });
  assert.deepEqual(
    [unknown.code, unknown.stdout],
    [7, "token=token-of-work\n[pr]\n[view]\n[5]\n[--json]\n[title]\n"],
  );
  assert.match((await box.run(["release", "list", "-R", "octo/lib"])).stdout, /token-of-other/u);
});

test("a CI rerun needs one approval for each rerun", { skip: !existsSync(gate) }, async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  await writeFile(
    path.join(box.store.directory, "config.json"),
    JSON.stringify({ rerunGate: path.join(gate, "gh") }),
  );
  const env = { XDG_STATE_HOME: path.join(box.directory, "state") };
  const approve = () =>
    box.spawn(path.join(gate, "ci-rerun"), ["approve", "octo/app", "9", "--reason", "test"], {
      env,
    });
  const api = "api -X POST repos/octo/app/actions/runs/9/rerun";
  const ways = [
    () => box.shell("gh run rerun 9 -R octo/app", { env }),
    () => box.shell(`gh ${api}`, { env }),
    () => box.run(["run", "rerun", "9", "-R", "octo/app"], { env }),
    () => box.run(api.split(" "), { env }),
  ];
  for (const rerun of ways) {
    assert.equal((await rerun()).code, 1);
    assert.equal((await approve()).code, 0);
    const approved = await rerun();
    assert.equal(approved.code, 0, approved.stderr);
    assert.match(approved.stdout, /^token=token-of-work$/mu);
    assert.equal((await rerun()).code, 1);
  }
  assert.equal(box.github.requests.length, 0);
});
