import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrokerState } from "../../src/broker/store.ts";
import { advanceUnheard } from "../../src/broker/unheard.ts";

const DAY_MS = 86_400_000;
const PROJECT = "11111111-2222-4333-8444-555555555555";
const OTHER_PROJECT = "66666666-7777-4888-9999-000000000000";
// The broker refuses this request, after all it had to send before it.
const MARKER = { type: "project-notice", id: "marker" };

let root: string;
let socketPath: string;
let broker: ChildProcess | undefined;
const listeners: Socket[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "project-notice-"));
  socketPath = join(root, "broker.sock");
  await startBroker();
});

afterEach(async () => {
  for (const socket of listeners.splice(0)) socket.destroy();
  await stopBroker();
  await rm(root, { recursive: true, force: true });
});

async function startBroker(): Promise<void> {
  const child = fork(
    join(import.meta.dirname, "project-notice-broker-process.fixture.ts"),
    [root, socketPath],
    { stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  broker = child;
  let errors = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    errors += chunk.toString();
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout?.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`broker exited: ${code}; ${errors}`)));
  });
}

async function stopBroker(): Promise<void> {
  if (!broker || broker.exitCode !== null) return;
  const exited = once(broker, "exit");
  broker.kill("SIGTERM");
  await exited;
}

async function restartBroker(): Promise<void> {
  await stopBroker();
  await startBroker();
}

async function moveClock(offset: number): Promise<void> {
  const child = broker as ChildProcess;
  const moved = once(child, "message");
  child.send(offset);
  await moved;
}

/** What the broker writes on one connection for `requests`. */
async function exchange(...requests: object[]): Promise<unknown[]> {
  const socket = connect(socketPath);
  try {
    await once(socket, "connect");
    const lines = createInterface({ input: socket });
    const sent = [...requests, MARKER];
    socket.write(sent.map((request) => `${JSON.stringify(request)}\n`).join(""));
    const received: unknown[] = [];
    for await (const line of lines) {
      const reply = JSON.parse(line) as { id?: unknown };
      if (reply.id === MARKER.id) break;
      received.push(reply);
    }
    return received;
  } finally {
    socket.destroy();
  }
}

const notice = (id: string, message = "nightly backup failed", project = PROJECT) => ({
  type: "project-notice",
  id,
  project,
  message,
});

async function submit(request: ReturnType<typeof notice>): Promise<void> {
  expect(await exchange(request)).toEqual([{ type: "project-notice-ack", id: request.id }]);
}

const subscribeToProject = { type: "subscribe", projects: [PROJECT] };

/** A manager that gets the notice `id` of the project and acknowledges it. */
async function acknowledge(id: string): Promise<void> {
  const received = await exchange(subscribeToProject, { type: "ack", id });
  expect(received).toContainEqual(expect.objectContaining({ type: "ci", id }));
}

/** A new subscriber of the project gets nothing when no notice waits. */
async function expectNothingWaiting(): Promise<void> {
  expect(await exchange(subscribeToProject)).toEqual([]);
}

async function state(): Promise<BrokerState> {
  return JSON.parse(await readFile(join(root, "state.json"), "utf8")) as BrokerState;
}

/** A subscriber of `project` that stays connected. It acknowledges nothing on its own. */
async function listen(project: string) {
  const received: unknown[] = [];
  const socket = connect(socketPath);
  listeners.push(socket);
  await once(socket, "connect");
  createInterface({ input: socket }).on("line", (line) => {
    const event = JSON.parse(line) as { type: string };
    if (event.type === "ci") received.push(event);
  });
  sendLine(socket, { type: "subscribe", projects: [project] });
  return { received, acknowledge: (id: string) => sendLine(socket, { type: "ack", id }) };
}

const sendLine = (socket: Socket, message: object) => socket.write(`${JSON.stringify(message)}\n`);

it("keeps a notice across a restart for the manager of its project and delivers it once", async () => {
  const id = randomUUID();
  const request = notice(id, "nightly backup failed\nsince an hour");
  await submit(request);
  await restartBroker();
  const unrelated = await listen(OTHER_PROJECT);
  const manager = await listen(PROJECT);
  await vi.waitFor(() => expect(manager.received).toHaveLength(1));
  expect(manager.received).toMatchObject([{ id, project: PROJECT, message: request.message }]);

  await submit(request);
  expect((await state()).pending).toMatchObject([{ id, project: PROJECT }]);
  manager.acknowledge(id);
  await vi.waitFor(async () => expect((await state()).pending).toEqual([]));

  await submit(request);
  await expectNothingWaiting();
  await restartBroker();
  await submit(request);
  await expectNothingWaiting();
  expect(manager.received).toHaveLength(1);
  expect(unrelated.received).toEqual([]);
});

it("refuses invalid input, stores nothing and keeps the connection", async () => {
  const id = randomUUID();
  // 4096 bytes in far fewer characters.
  const longest = `${"€".repeat(1365)}a`;
  const invalid = [
    { ...notice(id), id: undefined },
    { ...notice(id), id: 7 },
    notice(id.toUpperCase()),
    notice("not-a-uuid"),
    notice(id, "text", "PROJECT"),
    notice(id, "text", PROJECT.replaceAll("-", "")),
    notice(id, " \n\t "),
    { ...notice(id), message: 7 },
    notice(id, `${longest}a`),
    notice(id, "€".repeat(1366)),
  ];
  const replies = await exchange(...invalid, notice(id, longest));
  expect(replies).toEqual([
    ...invalid.map((request) => ({
      type: "project-notice-refused",
      id: typeof request.id === "string" ? request.id : null,
      reason: expect.any(String) as string,
    })),
    { type: "project-notice-ack", id },
  ]);
  expect((await state()).pending).toMatchObject([{ id, message: longest }]);
});

it("never raises the fallback alarm for a waiting notice that reads like a red CI", async () => {
  const id = randomUUID();
  await submit(notice(id, "CI red: acme/repo main\nfixture"));
  await restartBroker();
  // An answer proves that the start, with its migration of old entries, is over.
  await submit(notice(id));
  const data = await state();
  expect(advanceUnheard(data, () => false, 0).notices).toEqual([]);
  expect(advanceUnheard(data, () => false, DAY_MS).notices).toEqual([]);
  expect(data.pending).toEqual([expect.objectContaining({ id, source: "local" })]);
  expect(data.pending[0]).not.toHaveProperty("kind");
});

it("forgets an id 30 days after its acknowledgement, not before", async () => {
  const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
  await submit(notice(first));
  await acknowledge(first);

  await moveClock(30 * DAY_MS - 60_000);
  await submit(notice(first));
  await expectNothingWaiting();
  await submit(notice(second));
  await acknowledge(second);
  expect(Object.keys((await state()).localAcks ?? {})).toEqual([first, second]);

  await moveClock(30 * DAY_MS + 60_000);
  await submit(notice(first));
  expect((await state()).pending).toMatchObject([{ id: first }]);
  await submit(notice(third));
  await acknowledge(third);
  expect(Object.keys((await state()).localAcks ?? {})).toEqual([second, third]);
});
