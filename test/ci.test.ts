import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { type GithubReply, Sandbox } from "./support.ts";

const OID = "1111111111111111111111111111111111111111";

type State = "none" | "queued" | "running" | "passed" | "failed";

/** The reply of GitHub about one commit. `runs` are manual runs, which are not in its checks. */
function reply(state: State, runs: readonly [number, string][] = []): GithubReply {
  const finished = state === "passed" || state === "failed";
  const check = {
    name: "test",
    status: finished ? "COMPLETED" : "IN_PROGRESS",
    conclusion: { passed: "SUCCESS", failed: "FAILURE" }[state as string] ?? null,
    checkSuite: { workflowRun: { databaseId: 9, workflow: { name: "CI" } } },
  };
  const hasJobs = state !== "none" && state !== "queued";
  return {
    body: {
      data: {
        repository: {
          object: {
            oid: OID,
            checkSuites: {
              nodes: [
                // Other apps leave a suite open for ever. It must not hold the command.
                { status: "QUEUED", workflowRun: null },
                ...(state === "none"
                  ? []
                  : [
                      {
                        status: finished ? "COMPLETED" : "QUEUED",
                        conclusion: check.conclusion,
                        workflowRun: { databaseId: 9, workflow: { name: "CI" } },
                      },
                    ]),
                ...runs.map(([databaseId, conclusion]) => ({
                  status: "COMPLETED",
                  conclusion,
                  workflowRun: { databaseId, workflow: { name: "Publish" } },
                })),
              ],
            },
            statusCheckRollup: hasJobs
              ? { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [check] } }
              : null,
          },
        },
      },
    },
  };
}

async function withChecks(t: TestContext, ...states: (State | GithubReply)[]): Promise<Sandbox> {
  const box = await Sandbox.create(t);
  await box.account("work");
  box.github.on("POST", "/graphql", () => {
    const next = (states.length > 1 ? states.shift() : states[0]) ?? "none";
    return typeof next === "string" ? reply(next) : next;
  });
  return box;
}
const wait = (box: Sandbox, ...args: string[]) =>
  box.run(["ci", "wait", "--interval", "1", ...args]);

test("ci wait ends with 0 when the CI of the current commit passed", async (t) => {
  const box = await withChecks(t, "none", "queued", "running", "passed");
  const result = await wait(box);
  assert.equal(result.code, 0, result.stdout);
  assert.equal(box.github.requests.length, 4);
});

test("ci wait ends with 1 when CI failed, also after a failure of GitHub", async (t) => {
  const box = await withChecks(t, "running", { status: 502, body: "Bad gateway" }, "failed");
  const result = await wait(box, "main");
  assert.equal(result.code, 1);
  assert.match(result.stdout, /gh-axi run view 9/u);
});

test("ci wait counts the newest manual run and a run that could not start", async (t) => {
  const code = async (...args: Parameters<typeof reply>) =>
    (await wait(await withChecks(t, reply(...args)), "main")).code;
  assert.equal(await code("passed", [[10, "FAILURE"]]), 1);
  assert.equal(await code("none", [[10, "STARTUP_FAILURE"]]), 1);
  // The second try passed.
  const tries: [number, string][] = [
    [10, "FAILURE"],
    [11, "SUCCESS"],
  ];
  assert.equal(await code("passed", tries), 0);
});

test("ci wait finds the commit of a PR", async (t) => {
  const box = await withChecks(t, "passed");
  box.github.on("GET", "/repos/octo/app/pulls/5", { body: { head: { sha: OID } } });
  assert.equal((await wait(box, "5")).code, 0);
  assert.equal((box.github.requests.at(-1)?.body.variables as { commit: string }).commit, OID);
});

test("ci wait waits for one run", async (t) => {
  const box = await withChecks(t);
  const states: [string, string | null][] = [
    ["in_progress", null],
    ["completed", "cancelled"],
  ];
  box.github.on("GET", "/repos/octo/app/actions/runs/9", () => {
    const [status, conclusion] = states.shift() ?? [];
    return { body: { id: 9, name: "CI", status, conclusion, head_sha: OID, html_url: "x" } };
  });
  const result = await wait(box, "--run", "9");
  assert.equal(result.code, 1);
  assert.match(result.stdout, /^cancelled:/mu);
});

test("ci wait tells cancelled CI from failed CI", async (t) => {
  const output = async (state: State) =>
    (await wait(await withChecks(t, reply(state, [[10, "CANCELLED"]])), "main")).stdout;
  assert.match(await output("passed"), /^cancelled:/mu);
  assert.doesNotMatch(await output("failed"), /^cancelled:/mu);
});

test("ci wait does not take seven digits for a PR", async (t) => {
  const box = await withChecks(t, "passed");
  assert.equal((await wait(box, "1234567")).code, 0);
});

test("ci wait ends with 4 when the commit has no CI", async (t) => {
  assert.equal((await wait(await withChecks(t, "none"))).code, 4);
});

test("ci wait does not hide a lost login or a missing commit", async (t) => {
  const box = await withChecks(t, { status: 401, body: { message: "Bad credentials" } });
  assert.equal((await wait(box, "main")).code, 5);
  const missing = await withChecks(t, { body: { data: { repository: { object: null } } } });
  assert.equal((await wait(missing, "none")).code, 2);
});

/** The CI broker service: it keeps each event until a client acknowledges it. */
class FakeBroker {
  readonly file: string;
  readonly events = new Map<string, { project: string; message: string }>();
  readonly #sockets = new Set<Socket>();
  #server?: Server;
  constructor(file: string) {
    this.file = file;
  }
  async start(): Promise<void> {
    this.#server = createServer((socket) => {
      this.#sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => this.#sockets.delete(socket));
      let buffer = "";
      let projects: string[] = [];
      socket.on("data", (chunk) => {
        buffer += String(chunk);
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const frame = JSON.parse(line) as { type: string; projects: string[]; id: string };
          if (frame.type === "ack") this.events.delete(frame.id);
          if (frame.type !== "subscribe") continue;
          ({ projects } = frame);
          for (const [id, event] of this.events)
            if (projects.includes(event.project))
              socket.write(`${JSON.stringify({ type: "ci", id, ...event })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => this.#server?.listen(this.file, resolve));
  }
  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await new Promise((resolve) => this.#server?.close(resolve));
  }
}

const onlyLinux = {
  skip:
    process.platform === "win32" &&
    "test/windows-broker.test.ts has it, because this broker is only a socket",
};

test(
  "ci listen gives the waiting events of its project once, also after a restart",
  onlyLinux,
  async (t) => {
    const box = await Sandbox.create(t);
    const broker = new FakeBroker(path.join(box.directory, "run/broker.sock"));
    await broker.start();
    t.after(() => broker.stop());
    await writeFile(
      path.join(box.app, ".linear-project"),
      JSON.stringify({ project: "App", listen: "ci" }),
    );
    const cwd = path.join(box.app, "src");
    await mkdir(cwd);
    const listen = () =>
      box.run(["ci", "listen"], { cwd, env: { PI_GITHUB_BROKER_SOCKET: broker.file } });

    // The events arrived while no manager listened.
    broker.events.set("1", { project: "App", message: "main is red" });
    broker.events.set("2", { project: "App", message: "PR 5 is green" });
    broker.events.set("3", { project: "Other", message: "not for this manager" });
    const first = await listen();
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /main is red[\s\S]*PR 5 is green/u);
    assert.ok(!first.stdout.includes("not for this manager"));
    assert.deepEqual([...broker.events.keys()], ["3"]);

    // The next command waits while the broker is down, and gets only the new event.
    await broker.stop();
    const second = listen();
    broker.events.set("4", { project: "App", message: "main is green" });
    await broker.start();
    const { stdout } = await second;
    assert.match(stdout, /main is green/u);
    assert.ok(!stdout.includes("main is red"));
    assert.deepEqual([...broker.events.keys()], ["3"]);
  },
);

test("ci listen refuses a folder that does not listen", async (t) => {
  const box = await Sandbox.create(t);
  assert.equal((await box.run(["ci", "listen"])).code, 2);
});
