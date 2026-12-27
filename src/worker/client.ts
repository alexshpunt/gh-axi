import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { AppAccount } from "../accounts/types.ts";

const STARTUP_MS = 10_000;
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

/** A changed key, App or worker version gets a new socket, so an old worker never answers for it. */
async function socketPathFor(account: AppAccount): Promise<string> {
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
  return path.join(await runtimeDirectory(), `${hash.digest("hex").slice(0, 24)}.sock`);
}

/** Start a worker. If another process is faster, `flock` ends this one at once. */
function startWorker(socketPath: string, account: AppAccount): void {
  const { appId, installationId, privateKeyPath } = account;
  const config = JSON.stringify({ appId, installationId, privateKeyPath });
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  const child = spawn(
    "flock",
    ["-n", "-F", `${socketPath}.lock`, process.execPath, fileURLToPath(server), socketPath, config],
    { cwd: "/", detached: true, stdio: "ignore", env },
  );
  // Without a worker the request below fails and tells the user about the missing token.
  child.on("error", () => {});
  child.unref();
}

/** Returns undefined if no worker listens. */
function request(socketPath: string): Promise<string | undefined> {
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
        const { token, error } = JSON.parse(reply) as { token?: string; error?: string };
        if (token) resolve(token);
        else reject(new Error(error ?? "GH_AUTH_FAILED"));
      } catch {
        reject(new Error("The token worker of gh-axi gave no answer."));
      }
    });
  });
}

/** Get the installation token of an App account from the shared worker. */
export async function appToken(account: AppAccount): Promise<string> {
  const socketPath = await socketPathFor(account);
  const running = await request(socketPath);
  if (running) return running;
  startWorker(socketPath, account);
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    await delay(RETRY_MS);
    const token = await request(socketPath);
    if (token) return token;
  }
  throw new Error("The token worker of gh-axi did not start. It needs the `flock` command.");
}
