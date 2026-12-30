import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseOwn } from "../arguments.ts";
import { brokerSocketPath } from "../broker/paths.ts";
import { usage } from "../errors.ts";
import type { Output } from "../output.ts";
import { isWindows } from "../windows.ts";

const RECONNECT_MS = 1000;
/** Events that wait in the broker arrive together, so one call returns all of them. */
const COLLECT_MS = 500;
const MAX_FRAME_LENGTH = 1024 * 1024;

interface CiEvent {
  readonly id: string;
  readonly message: string;
}

/** The channels that the nearest `.linear-project` file selects with `"listen"`. */
function channelsOf(folder: string): string[] {
  let directory = folder;
  while (!existsSync(path.join(directory, ".linear-project"))) {
    const parent = path.dirname(directory);
    if (parent === directory) return [];
    directory = parent;
  }
  let binding: { listen?: unknown; project?: unknown; projects?: unknown };
  const file = path.join(directory, ".linear-project");
  try {
    binding = (JSON.parse(readFileSync(file, "utf8")) ?? {}) as typeof binding;
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
  const listen: unknown[] = [binding.listen].flat();
  const channels = [
    ...(listen.includes("ci") ? [binding.project, binding.projects].flat() : []),
    ...(listen.includes("alarms") ? [":alarms"] : []),
  ].filter((name): name is string => typeof name === "string" && name.trim() !== "");
  return [...new Set(channels.map((name) => name.trim()))];
}

function parseEvent(line: string, channels: readonly string[]): CiEvent | undefined {
  try {
    const { type, id, project, message, session } = JSON.parse(line) as Record<string, unknown>;
    const isOurs = type === "ci" && session === undefined && channels.includes(String(project));
    if (isOurs && typeof id === "string" && typeof message === "string") return { id, message };
  } catch {
    // The broker can be newer than this client. An unknown line is not an event for it.
  }
  return undefined;
}

/**
 * Print the CI events of the projects of this folder.
 *
 * The broker keeps each event until it is acknowledged, and that happens only after it was printed.
 * So an event that arrives between two calls is in the output of the next call.
 */
export async function listen(args: readonly string[]): Promise<Output> {
  parseOwn(args, {});
  if (isWindows)
    throw usage("`gh-axi ci listen` needs the GitHub broker service, which runs only on Linux.", [
      "Run `gh-axi ci wait` for one commit, PR or run",
    ]);
  const channels = channelsOf(process.cwd());
  if (channels.length === 0)
    throw usage(
      'This folder does not listen to CI. Its .linear-project file needs "listen": "ci".',
      ["Run `gh-axi ci wait` for one commit, PR or run"],
    );
  const printed = new Set<string>();
  let isReported = false;
  while (!(await receive(channels, printed))) {
    if (!isReported)
      process.stderr.write("gh-axi: no connection to the GitHub broker service. Trying again.\n");
    isReported = true;
    await delay(RECONNECT_MS);
  }
  return { help: ["Run `gh-axi ci listen` again in the background for the next events"] };
}

/** Use one connection. Returns true if events were printed and the command can end. */
function receive(channels: readonly string[], printed: Set<string>): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(brokerSocketPath());
    let buffer = "";
    let done = false;
    socket.setEncoding("utf8");
    socket.on("connect", () =>
      socket.write(`${JSON.stringify({ type: "subscribe", projects: channels })}\n`),
    );
    socket.on("error", () => {});
    socket.on("close", () => resolve(done));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      if (buffer.length > MAX_FRAME_LENGTH) socket.destroy();
      for (const line of lines) {
        const event = parseEvent(line, channels);
        if (!event) continue;
        const acknowledge = () => {
          if (!socket.destroyed) socket.write(`${JSON.stringify({ type: "ack", id: event.id })}\n`);
          if (done) return;
          done = true;
          setTimeout(() => socket.end(), COLLECT_MS);
        };
        // After a lost connection the broker can send an event that is printed already.
        if (printed.has(event.id)) acknowledge();
        else {
          printed.add(event.id);
          process.stdout.write(`${event.message}\n\n`, acknowledge);
        }
      }
    });
  });
}
