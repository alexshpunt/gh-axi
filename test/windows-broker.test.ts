import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createReceiver } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { test as anyTest, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { connectBroker, type Endpoint } from "../src/broker/connection.ts";
import { Sandbox, shims } from "./support.ts";

const test = (name: string, run: (t: TestContext) => Promise<void>) =>
  anyTest(name, { skip: process.platform !== "win32" }, run);

const PROJECT = randomUUID();
const program = path.join(shims, "../windows/gh-axi-broker.exe");

async function until<T>(what: string, get: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    const value = await get().catch(() => undefined);
    if (value !== undefined) return value;
    await delay(200);
  }
  throw new Error(`No ${what}`);
}

/** Send one notice for the project, as a service of this machine does. */
async function notify(file: string, message: string): Promise<true> {
  const socket = await connectBroker(file);
  try {
    const id = randomUUID();
    const request = { type: "project-notice", id, project: PROJECT, message };
    socket.write(`${JSON.stringify(request)}\n`);
    for await (const line of createInterface({ input: socket })) {
      assert.deepEqual(JSON.parse(line), { type: "project-notice-ack", id });
      return true;
    }
    throw new Error("The broker closed the connection.");
  } finally {
    socket.destroy();
  }
}

test("the broker runs without a window, starts again after a failure and loses no event", async (t) => {
  const box = await Sandbox.create(t);
  await box.account("work");
  const receiver = createReceiver((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(": connected\n\n");
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    receiver.closeAllConnections();
    receiver.close();
  });
  const home = path.join(box.directory, "home");
  const config = path.join(home, ".config/agent-infrastructure");
  await mkdir(config, { recursive: true });
  const receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  await writeFile(
    path.join(config, "worker.json"),
    JSON.stringify({ receiverUrl, consumerToken: "fixture" }),
  );

  const broker = spawn(program, ["octo"], { env: box.env, stdio: "ignore" });
  t.after(() => broker.kill());
  const file = path.join(home, ".local/state/pi-agent-github/broker.sock");
  const log = () => readFile(path.join(path.dirname(file), "broker.log"), "utf8");
  await until("broker", () => notify(file, "first")).catch(async (error: unknown) => {
    throw new Error(`${String(error)}: ${await log().catch(String)}`);
  });

  await writeFile(
    path.join(box.app, ".linear-project"),
    JSON.stringify({ project: PROJECT, listen: "ci" }),
  );
  const children = () => {
    const query = `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${broker.pid}').ProcessId`;
    const { stdout } = spawnSync("powershell.exe", ["-NoProfile", "-Command", query]);
    return String(stdout).trim().split(/\s+/u).filter(Boolean).map(Number);
  };
  const [child] = children();
  assert.ok(child);
  const before = await readFile(file, "utf8");
  process.kill(child, "SIGKILL");
  await until("new broker", async () =>
    (await readFile(file, "utf8")) === before ? undefined : notify(file, "second"),
  );
  const { stdout } = await box.run(["ci", "listen"]);
  assert.match(stdout, /first[^]*second/u);

  // A second start ends at once, and the end of the program ends the broker.
  assert.equal(spawnSync(program, ["octo"], { env: box.env, timeout: 10_000 }).status, 0);
  const [last = 0] = children();
  assert.ok(last);
  broker.kill();
  await until("end of the broker", async () => {
    try {
      process.kill(last, 0);
      return undefined;
    } catch {
      return true;
    }
  });
});

test("a client does not talk to a pipe that does not know the secret", async (t) => {
  const box = await Sandbox.create(t);
  const file = path.join(box.directory, "broker.sock");
  const pipe = `\\\\.\\pipe\\gh-axi-test-${randomUUID()}`;
  const received: string[] = [];
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      received.push(String(chunk));
      socket.write('{"type":"hello","proof":"wrong"}\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(pipe, resolve));
  t.after(() => server.close());
  const endpoint: Endpoint = { path: pipe, secret: "right" };
  await writeFile(file, JSON.stringify(endpoint));
  await assert.rejects(connectBroker(file), /No connection/u);
  assert.deepEqual(received, ['{"type":"hello"}\n']);
});
