import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { AccountStore } from "../src/accounts/store.ts";

const isWindows = process.platform === "win32";
/**
 * On Windows the fake `gh.exe` is Node.js under another name, and it loads this file first. So the
 * tests use a real program, as Windows gives a text with line breaks only to such a one.
 */
const FAKE_GH = `
if (require("node:path").basename(process.execPath) === "gh.exe") {
  // Node.js makes a path of the first argument.
  const [first, ...rest] = process.argv.slice(1);
  const args = [require("node:path").basename(first), ...rest];
  const lines = ["token=" + process.env.GH_TOKEN, ...args.map((argument) => "[" + argument + "]")];
  require("node:fs").writeSync(1, lines.join("\\n") + "\\n");
  process.exit(Number(process.env.FAKE_GH_EXIT ?? 0));
}
`;
const root = fileURLToPath(new URL("..", import.meta.url));
export const program = path.join(root, "dist/bin.js");
export const shims = path.join(root, "shims");

export interface GithubRequest {
  readonly method: string;
  /** Path with the query string. */
  readonly path: string;
  readonly token: string;
  readonly body: Record<string, unknown>;
}
export interface GithubReply {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  /** An object is sent as JSON, a text as it is. */
  readonly body?: unknown;
}
type Handler = (request: GithubRequest) => GithubReply | undefined;

async function readBody(message: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of message) text += String(chunk);
  if (!text) return {};
  return message.headers["content-type"]?.includes("form")
    ? Object.fromEntries(new URLSearchParams(text))
    : (JSON.parse(text) as Record<string, unknown>);
}

/** A GitHub on this machine. A handler that returns nothing leaves the request to the next one. */
export class FakeGithub {
  readonly requests: GithubRequest[] = [];
  readonly #handlers: Handler[] = [];
  readonly #server = createServer(async (message, response) => {
    const request: GithubRequest = {
      method: message.method ?? "",
      path: message.url ?? "",
      token: (message.headers.authorization ?? "").replace(/^\w+ /u, ""),
      body: await readBody(message),
    };
    this.requests.push(request);
    let reply: GithubReply | undefined;
    for (const handler of this.#handlers) if ((reply = handler(request))) break;
    const {
      status = 200,
      headers = {},
      body,
    } = reply ?? { status: 404, body: { message: "Not Found" } };
    const isText = typeof body === "string";
    response.writeHead(status, {
      "content-type": isText ? "text/plain" : "application/json",
      ...headers,
    });
    response.end(body === undefined ? undefined : isText ? body : JSON.stringify(body));
  });

  get origin(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }
  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
  }
  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }
  /** The newest handler is asked first. */
  use(handler: Handler): void {
    this.#handlers.unshift(handler);
  }
  on(method: string, route: string, reply: GithubReply | Handler): void {
    this.use((request) => {
      if (request.method !== method || request.path.split("?")[0] !== route) return undefined;
      return typeof reply === "function" ? reply(request) : reply;
    });
  }
}

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}
export interface RunOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly input?: string;
}

/** A user with an own home folder, a fake GitHub, a fake `gh` and one checkout of octo/app. */
export class Sandbox {
  readonly github = new FakeGithub();
  readonly directory: string;
  readonly store: AccountStore;
  constructor(directory: string) {
    this.directory = directory;
    this.store = new AccountStore(path.join(directory, "config"));
  }

  static async create(test: TestContext): Promise<Sandbox> {
    const sandbox = new Sandbox(await mkdtemp(path.join(tmpdir(), "gh-axi-test-")));
    test.after(() => sandbox.#remove());
    for (const folder of ["home", "run", "tmp", "bin"])
      await mkdir(path.join(sandbox.directory, folder), { mode: 0o700 });
    if (isWindows) {
      await writeFile(path.join(sandbox.directory, "fake-gh.cjs"), FAKE_GH);
      const program = path.join(sandbox.directory, "bin/gh.exe");
      await link(process.execPath, program).catch(() => copyFile(process.execPath, program));
    }
    await writeFile(
      path.join(sandbox.directory, "bin/gh"),
      `#!/bin/sh
printf 'token=%s\\n' "$GH_TOKEN"
for argument; do printf '[%s]\\n' "$argument"; done
exit "\${FAKE_GH_EXIT:-0}"
`,
      { mode: 0o755 },
    );
    await sandbox.github.start();
    await sandbox.checkout("app", "https://github.com/octo/app.git");
    return sandbox;
  }

  async #remove(): Promise<void> {
    await this.github.stop();
    // The token worker outlives the command that started it. Its socket is in this folder.
    if (isWindows) this.#stopWorkers();
    else spawnSync("pkill", ["-f", this.directory]);
    await rm(this.directory, { recursive: true, force: true, maxRetries: 5 });
  }

  #stopWorkers(): void {
    const name = path.basename(this.directory);
    const script = `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${name}*' } | ForEach-Object { Stop-Process -Force -Id $_.ProcessId }`;
    spawnSync("powershell.exe", ["-NoProfile", "-Command", script], { windowsHide: true });
  }

  get env(): Record<string, string> {
    if (isWindows) return this.#windowsEnv;
    return {
      PATH: [
        path.join(this.directory, "bin"),
        path.dirname(process.execPath),
        "/usr/bin",
        "/bin",
      ].join(":"),
      // Without a level Bash treats a socket on stdin as a remote login and ignores BASH_ENV.
      SHLVL: "1",
      HOME: path.join(this.directory, "home"),
      TMPDIR: path.join(this.directory, "tmp"),
      XDG_RUNTIME_DIR: path.join(this.directory, "run"),
      GH_AXI_CONFIG_DIR: this.store.directory,
      GH_AXI_TEST_GITHUB: this.github.origin,
    };
  }
  get #windowsEnv(): Record<string, string> {
    const { SystemRoot = "", ComSpec = "", PATH = "", PATHEXT = "" } = process.env;
    const git = PATH.split(";").find((folder) => existsSync(path.join(folder, "git.exe"))) ?? "";
    return {
      SystemRoot,
      ComSpec,
      // PowerShell finds an `.exe` by its short name only with this list.
      PATHEXT,
      PATH: [path.join(this.directory, "bin"), path.dirname(process.execPath), git].join(";"),
      USERPROFILE: path.join(this.directory, "home"),
      TEMP: path.join(this.directory, "tmp"),
      TMP: path.join(this.directory, "tmp"),
      NODE_OPTIONS: `--require "${path.join(this.directory, "fake-gh.cjs").replaceAll("\\", "/")}"`,
      GH_AXI_CONFIG_DIR: this.store.directory,
      GH_AXI_TEST_GITHUB: this.github.origin,
    };
  }
  get app(): string {
    return path.join(this.directory, "app");
  }

  async checkout(name: string, url: string): Promise<string> {
    const directory = path.join(this.directory, name);
    await mkdir(directory);
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["remote", "add", "origin", url],
      [
        "-c",
        "user.name=Human",
        "-c",
        "user.email=human@example.com",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "Start",
      ],
    ])
      assert.equal(spawnSync("git", args, { cwd: directory, env: this.env }).status, 0);
    return directory;
  }

  /** Add an account with the token `token-of-<name>`, as the user would do before. */
  async account(name: string): Promise<void> {
    await this.store.save(
      {
        id: name,
        kind: "token",
        identity: { login: name, name: `Name of ${name}`, email: `${name}@example.com` },
      },
      { kind: "token", token: `token-of-${name}` },
    );
    if ((await this.store.list()).length === 1) await this.store.setDefault(name);
  }

  /** A key and the replies of GitHub for the App 1 with the installation 2. */
  async app1(): Promise<string> {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = path.join(this.directory, "key.pem");
    await writeFile(key, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    this.github.on("GET", "/app", { body: { id: 1, slug: "helper" } });
    this.github.on("GET", "/app/installations", {
      body: [
        { id: 2, account: { login: "octo" }, repository_selection: "all", suspended_at: null },
      ],
    });
    this.github.on("POST", "/app/installations/2/access_tokens", {
      status: 201,
      body: { token: "token-of-the-app", expires_at: expires },
    });
    this.github.on("GET", "/users/helper%5Bbot%5D", { body: { login: "helper[bot]", id: 77 } });
    return key;
  }

  async spawn(
    command: string,
    args: readonly string[],
    options: RunOptions = {},
  ): Promise<RunResult> {
    const child = spawn(command, args, {
      cwd: options.cwd ?? this.app,
      env: { ...this.env, ...options.env },
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (status) => resolve(status ?? -1));
    });
    return { code, stdout, stderr };
  }
  /** Run gh-axi as an agent does: without a terminal. */
  run(args: readonly string[], options?: RunOptions): Promise<RunResult> {
    return this.spawn(process.execPath, [program, ...args], options);
  }
  /** Run a command in the shell of an agent, where git and gh are the shims. */
  shell(command: string, options: RunOptions = {}): Promise<RunResult> {
    const env = { BASH_ENV: path.join(shims, "bash-env"), ...options.env };
    return this.spawn("bash", ["-c", command], { ...options, env });
  }
  /** Run a command in a real terminal and type one line when `prompt` appears. */
  async terminal(
    command: string,
    prompt?: string,
    line = "",
  ): Promise<{ code: number; screen: string }> {
    const child = spawn("script", ["-qefc", command, "/dev/null"], {
      cwd: this.app,
      env: { ...this.env, SHELL: "/bin/bash" },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let screen = "";
    let typed = false;
    child.stdout.on("data", (chunk) => {
      screen += String(chunk);
      if (prompt && !typed && screen.includes(prompt)) {
        typed = true;
        child.stdin.write(`${line}\r`);
      }
    });
    const code = await new Promise<number>((resolve) =>
      child.on("exit", (status) => resolve(status ?? -1)),
    );
    child.stdin.destroy();
    return { code, screen };
  }
  /** The command line of gh-axi for a terminal. */
  get command(): string {
    return `'${process.execPath}' '${program}'`;
  }
}

/**
 * Compare output with the file that the user approved.
 *
 * GH_AXI_WRITE_APPROVED=1 writes the files. Show the difference to the user before you commit it.
 */
export async function assertApproved(name: string, result: RunResult): Promise<void> {
  const text = [
    `exit code: ${result.code}`,
    result.stdout,
    ...(result.stderr ? ["stderr:", result.stderr] : []),
  ]
    .join("\n")
    .replaceAll(/\S*\/gh-axi-output(?:-\d+)?\/[0-9a-f]{8}\.(\w+)"?/gu, "<full output>.$1");
  const file = path.join(root, "test/approved", `${name}.txt`);
  if (process.env.GH_AXI_WRITE_APPROVED === "1") {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  assert.ok(existsSync(file), `${file} does not exist`);
  assert.equal(text, await readFile(file, "utf8"));
}
