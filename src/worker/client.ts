import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { configDirectory } from "../accounts/access.ts";
import type { AppAccount } from "../accounts/types.ts";
import { isWindows } from "../windows.ts";

const STARTUP_MS = 10_000;
/** The variable that gives the secret to the worker. */
const WORKER_SECRET = "GH_AXI_WORKER_SECRET";
const REQUEST_MS = 30_000;
const RETRY_MS = 50;
const MAX_REPLY_LENGTH = 16_384;
const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const server = new URL(`./server${extension}`, import.meta.url);
const sources = [server, new URL(`../github/auth${extension}`, import.meta.url)];

async function runtimeDirectory(): Promise<string> {
  const uid = process.getuid?.();
  const runtime = process.env.XDG_RUNTIME_DIR;
  const directory =
    runtime && path.isAbsolute(runtime)
      ? path.join(runtime, "gh-axi")
      : path.join(tmpdir(), `gh-axi-${uid}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
    throw new Error("The runtime directory of gh-axi is not private.");
  return directory;
}

const SECRET_FILE = "worker-secret";
const SECRET_PATTERN = /^[0-9a-f]{64}$/u;

/**
 * A random text that only this user can read. On Windows each user can see and open the names of all
 * pipes. The secret makes the name impossible to guess, and the worker proves with it that it
 * belongs to this user. Other users have no right to write to the pipe, so they get no token.
 */
async function workerSecret(): Promise<string> {
  const file = path.join(configDirectory(), SECRET_FILE);
  await writeFile(file, randomBytes(32).toString("hex"), { flag: "wx" }).catch(() => {});
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    const secret = await readFile(file, "utf8").catch(() => "");
    if (SECRET_PATTERN.test(secret)) return secret;
    // Another process writes the file now.
    await delay(RETRY_MS);
  }
  throw new Error(`${file} is damaged. Remove it.`);
}

/** Where the worker of an account listens. */
interface Endpoint {
  readonly path: string;
  /** Only on Windows: the worker must answer with it. */
  readonly secret?: string;
}

/** A changed key, App or worker version gets a new socket, so an old worker never answers for it. */
async function endpointFor(account: AppAccount): Promise<Endpoint> {
  const key = await lstat(account.privateKeyPath).catch(() => undefined);
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify([
      account.appId,
      account.installationId,
      account.privateKeyPath,
      key && [key.dev, key.ino, key.size, key.mtimeMs, key.mode],
      process.env.GH_AXI_TEST_GITHUB,
    ]),
  );
  for (const source of sources) hash.update(await readFile(source));
  if (isWindows) {
    const secret = await workerSecret();
    return { path: `\\\\.\\pipe\\gh-axi-${hash.update(secret).digest("hex")}`, secret };
  }
  const name = `${hash.digest("hex").slice(0, 24)}.sock`;
  return { path: path.join(await runtimeDirectory(), name) };
}

/**
 * Start a worker. If another process is faster, this one ends at once: `flock` stops it, and Windows
 * gives the name of a pipe only to one process.
 */
function startWorker({ path: socketPath, secret }: Endpoint, account: AppAccount): void {
  const { appId, installationId, privateKeyPath } = account;
  const config = JSON.stringify({ appId, installationId, privateKeyPath });
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  // All agents share the worker. With the marks of a terminal, Circus would end it with this terminal or keep the
  // terminal awake for it.
  for (const mark of ["HC_SCOPE", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"]) delete env[mark];
  if (secret) env[WORKER_SECRET] = secret;
  const [command = "", ...args] = [
    ...(isWindows ? [] : ["flock", "-n", "-F", `${socketPath}.lock`]),
    process.execPath,
    fileURLToPath(server),
    socketPath,
    config,
  ];
  const child = spawn(command, args, {
    cwd: path.parse(process.execPath).root,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env,
  });
  // Without a worker the request below fails and tells the user about the missing token.
  child.on("error", () => {});
  child.unref();
}

/** Returns undefined if no worker listens. */
function request({ path: socketPath, secret }: Endpoint): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let reply = "";
    let connected = false;
    socket.setEncoding("utf8");
    socket.setTimeout(REQUEST_MS, () => socket.destroy());
    socket.on("connect", () => {
      connected = true;
      socket.write("token\n");
    });
    socket.on("data", (chunk: string) => {
      reply += chunk;
      if (reply.length > MAX_REPLY_LENGTH) socket.destroy();
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (!connected) return resolve(undefined);
      try {
        const { token, error, proof } = JSON.parse(reply) as {
          token?: string;
          error?: string;
          proof?: string;
        };
        if (proof !== secret)
          reject(new Error("Another program answers in place of the token worker of gh-axi."));
        else if (token) resolve(token);
        else reject(new Error(error ?? "GH_AUTH_FAILED"));
      } catch {
        reject(new Error("The token worker of gh-axi gave no answer."));
      }
    });
  });
}

/** Get the installation token of an App account from the shared worker. */
export async function appToken(account: AppAccount): Promise<string> {
  const endpoint = await endpointFor(account);
  const running = await request(endpoint);
  if (running) return running;
  startWorker(endpoint, account);
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    await delay(RETRY_MS);
    const token = await request(endpoint);
    if (token) return token;
  }
  const need = isWindows ? "" : " It needs the `flock` command.";
  throw new Error(`The token worker of gh-axi did not start.${need}`);
}
