import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { type GithubReply, assertApproved, Sandbox } from "./support.ts";

const HEAD = "1111111111111111111111111111111111111111";
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000 - 60_000).toISOString();

const checkRun = (name: string, conclusion: string, run: number) => ({
  name,
  status: "COMPLETED",
  conclusion,
  checkSuite: { workflowRun: { databaseId: run, workflow: { name: "CI" } } },
});
const suite = (run: number, workflow: string, conclusion: string) => ({
  status: "COMPLETED",
  conclusion,
  workflowRun: { databaseId: run, workflow: { name: workflow } },
});
const checks = {
  repository: {
    object: {
      oid: HEAD,
      checkSuites: { nodes: [suite(9, "CI", "FAILURE")] },
      statusCheckRollup: {
        contexts: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            checkRun("build", "SUCCESS", 9),
            checkRun("test", "FAILURE", 9),
            checkRun("deploy", "SKIPPED", 10),
            { context: "coverage", state: "SUCCESS" },
          ],
        },
      },
    },
  },
};
const pull = {
  number: 5,
  title: "Add the export",
  state: "OPEN",
  isDraft: false,
  url: "https://github.com/octo/app/pull/5",
  body: "Adds the export.\n\n- CSV\n- JSON",
  headRefName: "export",
  baseRefName: "main",
  headRefOid: HEAD,
  mergeable: "MERGEABLE",
  reviewDecision: "CHANGES_REQUESTED",
  additions: 120,
  deletions: 8,
  changedFiles: 4,
  updatedAt: ago(3),
  author: { login: "ann" },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
  comments: {
    totalCount: 1,
    nodes: [{ author: { login: "ben" }, createdAt: ago(2), body: "Does it need a test?" }],
  },
  reviews: {
    totalCount: 1,
    nodes: [{ author: { login: "eva" }, state: "CHANGES_REQUESTED", body: "One problem." }],
  },
  reviewThreads: {
    totalCount: 2,
    nodes: [
      {
        id: "PRRT_1",
        isResolved: true,
        path: "src/a.ts",
        line: 3,
        comments: { nodes: [{ databaseId: 70, author: { login: "eva" }, body: "Old." }] },
      },
      {
        id: "PRRT_2",
        isResolved: false,
        path: "src/export.ts",
        line: 40,
        comments: {
          nodes: [
            { databaseId: 71, author: { login: "eva" }, body: "This fails for an empty list." },
            {
              databaseId: 72,
              author: { login: "ann" },
              body: "I will fix it.\n\nhelp[1]:\n  Not a command",
            },
          ],
        },
      },
    ],
  },
};

/** A GitHub with one open PR of octo/app whose CI failed. */
async function withPull(
  test: Parameters<typeof Sandbox.create>[0],
  body = pull.body,
): Promise<Sandbox> {
  const box = await Sandbox.create(test);
  await box.account("work");
  box.github.on("POST", "/graphql", ({ body: request }): GithubReply => {
    const query = String(request.query);
    if (query.includes("statusCheckRollup {\n          contexts"))
      return { body: { data: checks } };
    if (query.includes("headRefName: $branch"))
      return {
        body: {
          data: {
            repository: {
              pullRequests: {
                nodes: [
                  // A fork has a branch with the same name.
                  { number: 7, state: "OPEN", headRepositoryOwner: { login: "ann" } },
                  { number: 5, state: "OPEN", headRepositoryOwner: { login: "octo" } },
                ],
              },
            },
          },
        },
      };
    if (query.includes("pullRequest(number"))
      return { body: { data: { repository: { pullRequest: { ...pull, body } } } } };
    return { body: { data: { repository: { pullRequests: { totalCount: 1, nodes: [pull] } } } } };
  });
  return box;
}

test("pr lists the open PRs", async (t) => {
  await assertApproved("pr-list", await (await withPull(t)).run(["pr"]));
});

test("pr view shows the PR, its failed checks and the next commands", async (t) => {
  const box = await withPull(t);
  await assertApproved("pr-view", await box.run(["pr", "view", "5"]));
  await assertApproved("pr-view-comments", await box.run(["pr", "view", "5", "--comments"]));
});

test("pr view finds the PR of the current branch", async (t) => {
  const box = await withPull(t);
  await box.spawn("git", ["switch", "-qc", "export"]);
  assert.match((await box.run(["pr", "view"])).stdout, /^number: 5$/mu);
  assert.equal((box.github.requests[0]?.body.variables as { branch: string }).branch, "export");
  const number = async (target: string) => {
    await box.run(["pr", "view", target]);
    const request = box.github.requests.findLast(({ body }) =>
      String(body.query).includes("pullRequest(number"),
    );
    return (request?.body.variables as { number: number }).number;
  };
  assert.equal(await number("export"), 5);
  assert.equal(await number("ann:export"), 7);
  assert.equal((await box.run(["pr", "view", "eva:export"])).code, 2);
});

test("pr view cuts a long body and saves the complete text", async (t) => {
  const long = "0123456789".repeat(1000);
  const { stdout } = await (await withPull(t, long)).run(["pr", "view", "5"]);
  assert.ok(stdout.length < 6000);
  const file = /full_body: "?([^"\n]+)/u.exec(stdout)?.[1] ?? "";
  assert.equal(await readFile(file, "utf8"), long);
});

test("pr create opens a PR from the current branch", async (t) => {
  const box = await withPull(t);
  await box.spawn("git", ["switch", "-qc", "export"]);
  box.github.on("GET", "/repos/octo/app", { body: { default_branch: "trunk" } });
  box.github.on("POST", "/repos/octo/app/pulls", {
    status: 201,
    body: { number: 6, html_url: "https://github.com/octo/app/pull/6" },
  });
  // The URL in the body must not select another repository.
  const text = "https://github.com/octo/other/issues/3";
  const args = ["pr", "create", "--title", "Add the export", "--body", text];
  await assertApproved("pr-create", await box.run(args));
  assert.deepEqual(box.github.requests.at(-1)?.body, {
    title: "Add the export",
    head: "export",
    base: "trunk",
    body: text,
    draft: false,
  });
  const file = await box.run(["pr", "create", "-t", "T", "-B", "main", "-F", "-"], {
    input: "From stdin",
  });
  assert.equal(file.code, 0);
  assert.equal(box.github.requests.at(-1)?.body.body, "From stdin");
});

test("pr create from a fork opens the PR in the base repository", async (t) => {
  const box = await withPull(t);
  await box.spawn("git", ["remote", "rename", "origin", "upstream"]);
  await box.spawn("git", ["remote", "add", "origin", "https://github.com/ann/app.git"]);
  await box.spawn("git", ["switch", "-qc", "export"]);
  box.github.on("POST", "/repos/octo/app/pulls", {
    status: 201,
    body: { number: 6, html_url: "x" },
  });
  assert.equal((await box.run(["pr", "create", "-t", "T", "-B", "main"])).code, 0);
  assert.equal(box.github.requests.at(-1)?.body.head, "ann:export");
});

test("pr create shows why GitHub refused the PR", async (t) => {
  const box = await withPull(t);
  box.github.on("POST", "/repos/octo/app/pulls", {
    status: 422,
    body: {
      message: "Validation Failed",
      errors: [{ message: "A pull request already exists for octo:main." }],
    },
  });
  await assertApproved(
    "pr-create-refused",
    await box.run(["pr", "create", "-t", "T", "-B", "main"]),
  );
});

test("pr merge merges exactly the commit that it saw and deletes the branch", async (t) => {
  const box = await withPull(t);
  box.github.on("GET", "/repos/octo/app/pulls/5", {
    body: { head: { sha: HEAD, ref: "feature/export", repo: { full_name: "octo/app" } } },
  });
  box.github.on("PUT", "/repos/octo/app/pulls/5/merge", {
    body: { sha: "2".repeat(40), merged: true },
  });
  box.github.on("DELETE", "/repos/octo/app/git/refs/heads/feature/export", { status: 204 });
  await assertApproved(
    "pr-merge",
    await box.run(["pr", "merge", "5", "--squash", "--delete-branch"]),
  );
  assert.deepEqual(box.github.requests.at(-2)?.body, { merge_method: "squash", sha: HEAD });
  assert.equal(box.github.requests.at(-1)?.method, "DELETE");

  box.github.on("PUT", "/repos/octo/app/pulls/5/merge", {
    status: 405,
    body: { message: 'Required status check "test" is failing.' },
  });
  await assertApproved("pr-merge-refused", await box.run(["pr", "merge", "5", "--squash", "-d"]));
  assert.equal(box.github.requests.at(-1)?.method, "PUT");
});

test("a wrong repository or number changes nothing", async (t) => {
  const box = await withPull(t);
  const edit = ["--replace", "a", "--with", "b"];
  for (const args of [
    ["pr", "merge", "5", "--squash", "-R", "app"],
    ["release", "delete", "v1", "-R", "example.com/octo/app"],
    ["pr", "edit", "fix-5", ...edit],
    ["issue", "edit", "https://github.com/octo/app", ...edit],
  ]) {
    const result = await box.run(args);
    assert.equal(result.code, 2, result.stdout);
  }
  assert.equal(box.github.requests.length, 0);
});

test("edit replaces one part of a body", async (t) => {
  const box = await withPull(t);
  // The web editor of GitHub saves CRLF line ends.
  box.github.on("GET", "/repos/octo/app/issues/5", { body: { body: "one\r\ntwo\r\none" } });
  box.github.on("PATCH", "/repos/octo/app/issues/5", { body: {} });
  const edit = (kind: string, old: string, next: string) =>
    box.run([kind, "edit", "5", "--replace", old, "--with", next]);
  assert.equal((await edit("pr", "two\none", "$& 2")).code, 0);
  assert.deepEqual(box.github.requests.at(-1)?.body, { body: "one\n$& 2" });
  assert.equal((await edit("issue", "two", "")).code, 0);
  assert.deepEqual(box.github.requests.at(-1)?.body, { body: "one\n\none" });
  // Not found and not unique: nothing changes.
  const sent = box.github.requests.length;
  assert.equal((await edit("issue", "three", "x")).code, 2);
  assert.equal((await edit("issue", "one", "x")).code, 2);
  assert.ok(box.github.requests.slice(sent).every((request) => request.method === "GET"));
});

const run = {
  id: 9,
  name: "CI",
  display_title: "Add the export",
  status: "completed",
  conclusion: "failure",
  head_branch: "export",
  head_sha: HEAD,
  event: "push",
  created_at: ago(5),
  html_url: "https://github.com/octo/app/actions/runs/9",
};

test("run lists the runs, and run view shows the log of a failed job", async (t) => {
  const box = await withPull(t);
  box.github.on("GET", "/repos/octo/app/actions/runs", {
    body: { total_count: 40, workflow_runs: [run] },
  });
  box.github.on("GET", "/repos/octo/app/actions/runs/9", { body: run });
  box.github.on("GET", "/repos/octo/app/actions/runs/9/jobs", {
    body: {
      jobs: [
        { id: 91, name: "build", status: "completed", conclusion: "success", steps: [] },
        {
          id: 92,
          name: "test",
          status: "completed",
          conclusion: "failure",
          steps: [
            { name: "Install", conclusion: "success", started_at: "2026-12-27T10:00:00Z" },
            { name: "Run the tests", conclusion: "failure", started_at: "2026-12-27T10:01:00Z" },
          ],
        },
        {
          id: 94,
          name: "test (windows)",
          status: "completed",
          conclusion: "failure",
          steps: [{ name: "Run the tests", conclusion: "failure" }],
        },
        { id: 93, name: "lint", status: "completed", conclusion: "failure", steps: [] },
      ],
    },
  });
  // The first step also wrote an error, but it was permitted to fail.
  const log = (seconds: number) =>
    [
      "10:00:00.1Z ##[group]Run npm ci",
      "10:00:00.1Z env:",
      "10:00:00.1Z ##[endgroup]",
      "10:00:01.1Z ##[error]The cache is not available.",
      "10:01:00.1Z ##[group]Run npm test",
      "10:01:00.1Z env:",
      "10:01:00.1Z   CI: true",
      "10:01:00.1Z ##[endgroup]",
      `10:01:01.1Z \u001b[31mExpected 2, got 3\u001b[0m after ${seconds} s`,
      "10:01:02.1Z ##[error]Process completed with exit code 1.",
      "10:01:03.1Z Post job cleanup.",
      "10:01:03.1Z Clean up",
    ]
      .map((line) => `2026-12-27T${line}`)
      .join("\r\n");
  box.github.on("GET", "/repos/octo/app/actions/jobs/92/logs", { body: log(4) });
  box.github.on("GET", "/repos/octo/app/actions/jobs/94/logs", {
    body: log(7).split("\r\n").slice(4).join("\r\n"),
  });
  await assertApproved("run-list", await box.run(["run", "--branch", "export"]));
  const view = await box.run(["run", "view", "9"]);
  await assertApproved("run-view", view);
  const file = /92,test,Run the tests,"?([^"\n]+)/u.exec(view.stdout)?.[1] ?? "";
  assert.match(await readFile(file, "utf8"), /^Clean up$/mu);

  box.github.on("GET", "/repos/octo/app/actions/jobs/92", {
    body: {
      id: 92,
      run_id: 9,
      name: "test",
      status: "completed",
      conclusion: "failure",
      steps: [],
    },
  });
  await assertApproved("run-view-job", await box.run(["run", "view", "--job", "92"]));
});

test("run view shows the end of a log of some MiB", async (t) => {
  const box = await withPull(t);
  const job = { id: 95, run_id: 9, name: "test", status: "completed", conclusion: "success" };
  box.github.on("GET", "/repos/octo/app/actions/jobs/95", { body: job });
  box.github.on("GET", "/repos/octo/app/actions/jobs/95/logs", {
    body: `${"0123456789\n".repeat(300_000)}The end`,
  });
  const { stdout } = await box.run(["run", "view", "--job", "95"]);
  assert.match(stdout, /^ {2}The end$/mu);
  assert.ok(stdout.length < 6000);
});

test("the next commands name the repository that the command line named", async (t) => {
  const { stdout } = await (await withPull(t)).run(["pr", "view", "5", "-R", "octo/app"]);
  assert.match(stdout, /^ {2}Run `gh-axi run view 9 -R octo\/app`$/mu);
});

test("api sends the method and the fields as gh does", async (t) => {
  const box = await withPull(t);
  await box.account("other");
  await box.store.setRepository("octo/lib", "other");
  box.github.use(() => ({ body: { ok: true } }));
  const last = async (...args: string[]) => {
    const result = await box.run(["api", ...args]);
    assert.deepEqual([result.code, result.stdout], [0, '{"ok":true}\n']);
    const { method, path, body } = box.github.requests.at(-1) ?? {};
    return [method, path, body];
  };
  assert.deepEqual(await last("repos/{owner}/{repo}/labels"), [
    "GET",
    "/repos/octo/app/labels",
    {},
  ]);
  assert.deepEqual(await last("repos/octo/app/labels", "-f", "name=1", "-F", "count=1"), [
    "POST",
    "/repos/octo/app/labels",
    { name: "1", count: 1 },
  ]);
  assert.deepEqual(await last("-X", "GET", "search/issues", "-f", "q=is:pr a+b"), [
    "GET",
    "/search/issues?q=is%3Apr+a%2Bb",
    {},
  ]);
  await last("--paginate", "repos/octo/lib/labels");
  assert.equal(box.github.requests.at(-1)?.token, "token-of-other");
  // `gh` runs what gh-axi does not know.
  for (const args of [
    ["-X", "GET", "search/issues", "--input", "query.json"],
    ["repos/{owner}/{repo}/branches/{branch}"],
  ])
    assert.equal(
      (await box.run(["api", ...args])).stdout,
      ["token=token-of-work", "[api]", ...args.map((arg) => `[${arg}]`), ""].join("\n"),
    );
});

test("api graphql sends POST and returns the result of the query", async (t) => {
  const box = await withPull(t);
  box.github.on("POST", "/graphql", { body: { data: { viewer: { login: "work" } } } });
  const query = "query($n: Int!) { viewer { login } }";
  const result = await box.run(["api", "graphql", "-f", `query=${query}`, "-F", "n=3"]);
  assert.deepEqual(JSON.parse(result.stdout), { data: { viewer: { login: "work" } } });
  assert.deepEqual(box.github.requests, [
    {
      method: "POST",
      path: "/graphql",
      token: "token-of-work",
      body: { query, variables: { n: 3 } },
    },
  ]);
  await box.run(["api", "graphql", "-f", `query=${query}`, "-f", "operationName=Me"]);
  assert.deepEqual(box.github.requests.at(-1)?.body, { query, variables: {}, operationName: "Me" });
  box.github.on("POST", "/graphql", {
    body: { errors: [{ message: "Field 'x' doesn't exist on type 'Query'" }] },
  });
  await assertApproved("api-graphql-error", await box.run(["api", "graphql", "-f", "query={ x }"]));
});

test("api joins the pages of a list", async (t) => {
  const box = await withPull(t);
  box.github.on("GET", "/repos/octo/app/labels", ({ path }) =>
    path.includes("page=2")
      ? { body: [{ id: 3 }] }
      : {
          body: [{ id: 1 }, { id: 2 }],
          headers: { link: '<https://api.github.com/repos/octo/app/labels?page=2>; rel="next"' },
        },
  );
  const { stdout } = await box.run(["api", "--paginate", "repos/octo/app/labels"]);
  assert.deepEqual(JSON.parse(stdout), [{ id: 1 }, { id: 2 }, { id: 3 }]);
});

test("api cuts a large response and gives the path of the full output", async (t) => {
  const box = await withPull(t);
  const large = { items: Array.from({ length: 3000 }, (_, id) => ({ id, name: `item ${id}` })) };
  box.github.on("GET", "/repos/octo/app/large", { body: large });
  const cut = await box.run(["api", "repos/octo/app/large"]);
  assert.ok(cut.stdout.length < 25_000);
  const file = /((?:[A-Z]:)?\/\S+\.txt)/u.exec(cut.stderr)?.[1] ?? "";
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), large);
  await assertApproved("api-cut", { ...cut, stdout: "<first 20,000 characters>" });
  const full = await box.run(["api", "repos/octo/app/large", "--full"]);
  assert.deepEqual(JSON.parse(full.stdout), large);
});

test("errors of GitHub and wrong arguments give a clear text", async (t) => {
  const box = await withPull(t);
  await assertApproved("api-not-found", await box.run(["api", "repos/octo/app/none"]));
  await assertApproved("pr-merge-no-method", await box.run(["pr", "merge", "5"]));
  await assertApproved("status", await box.run(["status"]));
});
