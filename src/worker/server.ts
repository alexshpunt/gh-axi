import { chmod, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { requestCoordinator } from "../accounts/access.ts";
import { GithubAppAuth, parseAppConfig } from "../github/auth.ts";
import { githubFetch } from "../github/api-fetch.ts";
import { isWindows } from "../windows.ts";

/**
 * Keeps the short-lived token of one GitHub App in memory, for all agents on the machine.
 *
 * The client starts it below `flock`, so only one worker per socket runs. That worker can replace a
 * socket file that a crashed worker left. On Windows it listens on a pipe, which has no file.
 */
const IDLE_MS = 10 * 60_000;
const MAX_REQUEST_LENGTH = 1024;

const [socketPath, config] = process.argv.slice(2);
if (!socketPath || !config) throw new Error("Usage: server <socket> <app settings>");
/** The answers have it on Windows, see `workerSecret` in the client. */
const proof = process.env.GH_AXI_WORKER_SECRET;
const auth = new GithubAppAuth(parseAppConfig(JSON.parse(config)), {
  fetcher: githubFetch(),
  coordinator: requestCoordinator(),
});

function stop(): void {
  auth.clear();
  process.exit();
}
let idle = setTimeout(stop, IDLE_MS);

const server = createServer((socket) => {
  clearTimeout(idle);
  let input = "";
  socket.setEncoding("utf8");
  socket.setTimeout(30_000, () => socket.destroy());
  socket.on("error", () => {});
  socket.on("close", () => {
    clearTimeout(idle);
    idle = setTimeout(stop, IDLE_MS);
  });
  socket.on("data", (chunk: string) => {
    input += chunk;
    if (input.length > MAX_REQUEST_LENGTH) socket.destroy();
    if (!input.includes("\n")) return;
    socket.removeAllListeners("data");
    auth.getToken().then(
      ({ token }) => socket.end(`${JSON.stringify({ token, proof })}\n`),
      (error: unknown) =>
        socket.end(
          `${JSON.stringify({ error: error instanceof Error ? error.message : "GH_AUTH_FAILED", proof })}\n`,
        ),
    );
  });
});
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
// Another worker has this pipe.
server.on("error", stop);
if (!isWindows) await rm(socketPath, { force: true });
server.listen(socketPath, () => {
  if (!isWindows) void chmod(socketPath, 0o600);
});
