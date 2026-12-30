import { randomBytes } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { isWindows, replaceFile } from "../windows.ts";

/**
 * Where the broker listens. On Linux this is the socket file itself. On Windows the file has the
 * name of a pipe and a secret, and only this user can read it.
 *
 * Each user of Windows sees the names of all pipes and can open one after the broker ended. So the
 * broker proves with the secret that it belongs to this user. Other users have no right to write to
 * its pipe, and it says nothing before the first request.
 */
export interface Endpoint {
  readonly path: string;
  readonly secret?: string;
}

const ANSWER_MS = 10_000;
const MAX_ANSWER_LENGTH = 1024;

export function newEndpoint(file: string): Endpoint {
  if (!isWindows) return { path: file };
  const [name, secret] = [randomBytes(16), randomBytes(32)].map((bytes) => bytes.toString("hex"));
  return { path: `\\\\.\\pipe\\gh-axi-broker-${name}`, secret };
}

/** Tell the clients on Windows about the pipe, after the broker listens on it. */
export async function publishEndpoint(file: string, endpoint: Endpoint): Promise<void> {
  if (!isWindows) return;
  const next = `${file}.${process.pid}`;
  await writeFile(next, JSON.stringify(endpoint));
  try {
    await replaceFile(next, file);
  } catch (error) {
    await unlink(next);
    throw error;
  }
}

/** Connect to the broker, and on Windows check that it is the broker of this user. */
export async function connectBroker(file: string): Promise<Socket> {
  const { path, secret }: Endpoint = isWindows
    ? (JSON.parse(await readFile(file, "utf8")) as Endpoint)
    : { path: file };
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.setEncoding("utf8");
    const fail = () => reject(new Error("No connection to the GitHub broker."));
    const finish = () => {
      socket.setTimeout(0);
      socket.removeAllListeners();
      socket.on("error", () => {});
      resolve(socket);
    };
    socket.on("error", () => {});
    socket.on("close", fail);
    if (!secret) return socket.on("connect", finish);
    let answer = "";
    socket.setTimeout(ANSWER_MS, () => socket.destroy());
    socket.on("connect", () => socket.write(`${JSON.stringify({ type: "hello" })}\n`));
    // The broker sends nothing else before a subscription, so the answer is all that arrives.
    socket.on("data", (chunk: string) => {
      answer += chunk;
      if (answer === `${JSON.stringify({ type: "hello", proof: secret })}\n`) finish();
      else if (answer.includes("\n") || answer.length > MAX_ANSWER_LENGTH) socket.destroy();
    });
  });
}
