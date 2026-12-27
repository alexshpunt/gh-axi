import { setTimeout as delay } from "node:timers/promises";
import { parseOwn, positiveInteger } from "../arguments.ts";
import {
  CANCELLED,
  checksOutput,
  checkState,
  failedRunHelp,
  isCancelled,
  readChecks,
} from "../checks.ts";
import { type CommandContext, commandContext } from "../context.ts";
import { errorOutput, usage, UsageError } from "../errors.ts";
import { currentCommit } from "../git.ts";
import { GithubApiError } from "../github/client.ts";
import { type Output, Result } from "../output.ts";
import { issueNumber } from "../repository.ts";
import { listen } from "./listen.ts";
import type { WorkflowRun } from "./run.ts";

/** GitHub stops a job after six hours. */
const DEFAULT_TIMEOUT_MINUTES = 360;
const DEFAULT_INTERVAL_SECONDS = 15;
/** GitHub starts the workflows some seconds after a push. */
const POLLS_WITHOUT_CI = 4;
const EXIT = { passed: 0, failed: 1, pending: 3, none: 4 } as const;
/** Without its own code, an error of gh-axi would look like failed CI. */
const EXIT_ERROR = 5;
/** After a good answer these can fail for a short time, or for good: a renewed login, the query. */
const MAYBE_TEMPORARY = new Set(["GH_AUTH_FAILED", "GH_GRAPHQL_ERROR"]);
const MAX_FAILURES = 20;
/** Failures of the network or of GitHub that end without an action of the agent. */
const TEMPORARY = new Set([
  "GH_REQUEST_FAILED",
  "GH_TIMEOUT",
  "GH_SERVER_ERROR",
  "GH_RATE_LIMITED",
]);

interface CiResult {
  readonly state: keyof typeof EXIT;
  readonly output: Record<string, unknown>;
  readonly help: readonly string[];
}

async function readRun({ client, repository }: CommandContext, id: string): Promise<CiResult> {
  const { data: run } = await client.rest<WorkflowRun>(
    "GET",
    `/repos/${repository}/actions/runs/${id}`,
  );
  const state = checkState(run.status, run.conclusion);
  return {
    state: state === "skipped" ? "passed" : state,
    output: {
      ci: state,
      ...(isCancelled(run.conclusion) ? CANCELLED : {}),
      run: run.id,
      workflow: run.name ?? "",
      commit: run.head_sha,
      url: run.html_url,
    },
    help: state === "failed" ? [`Run \`gh-axi run view ${id} -R ${repository}\``] : [],
  };
}

async function readCommit(context: CommandContext, commit: string): Promise<CiResult> {
  const checks = await readChecks(context, commit);
  return {
    state: checks.state,
    output: { ...checksOutput(checks), commit: checks.commit },
    help: failedRunHelp(checks),
  };
}

/** Find the commit once, so a later push does not change what the command waits for. */
async function findCommit(context: CommandContext, target: string | undefined): Promise<string> {
  // Seven or more digits are a commit: no repository has so many PRs.
  const pull = /^\d{7,}$/u.test(target ?? "") ? undefined : issueNumber(target);
  if (!pull) return (await readChecks(context, target ?? currentCommit())).commit;
  const { client, repository } = context;
  const { data } = await client.rest<{ head: { sha: string } }>(
    "GET",
    `/repos/${repository}/pulls/${pull}`,
  );
  return data.head.sha;
}

async function wait(args: readonly string[]): Promise<Result> {
  const { values, positionals } = parseOwn(
    args,
    { run: { type: "string" }, timeout: { type: "string" }, interval: { type: "string" } },
    ["Run `gh-axi ci wait [PR|commit|branch]`", "Run `gh-axi ci wait --run <id>`"],
  );
  if (positionals.length > 1 || (values.run && positionals.length > 0))
    throw usage("Give one PR, commit, branch or run.");
  const minutes = positiveInteger(values.timeout, DEFAULT_TIMEOUT_MINUTES, "--timeout");
  const interval = positiveInteger(values.interval, DEFAULT_INTERVAL_SECONDS, "--interval") * 1000;
  const context = await commandContext(args);
  const commit = values.run ? undefined : await findCommit(context, positionals[0]);
  const read = () => (commit ? readCommit(context, commit) : readRun(context, values.run ?? ""));

  const deadline = Date.now() + minutes * 60_000;
  let last: CiResult | undefined;
  let failures = 0;
  for (let empty = 0; ; await delay(interval)) {
    try {
      last = await read();
      failures = 0;
      if (last.state === "none") empty++;
      if (last.state === "passed" || last.state === "failed" || empty >= POLLS_WITHOUT_CI) break;
    } catch (error) {
      if (!(error instanceof GithubApiError)) throw error;
      const canRecover = last && MAYBE_TEMPORARY.has(error.code) && ++failures < MAX_FAILURES;
      if (!canRecover && !TEMPORARY.has(error.code)) throw error;
      if (Date.now() >= deadline && !last) throw error;
    }
    if (Date.now() >= deadline) break;
  }
  const { state, output, help } = last ?? { state: "pending", output: { ci: "pending" }, help: [] };
  return new Result(
    {
      repository: context.repository,
      ...output,
      ...(state === "pending" ? { timeout: `CI did not end in ${minutes} minutes` } : {}),
      ...(help.length > 0 ? { help } : {}),
    },
    EXIT[state],
  );
}

function waitError(error: unknown): Result {
  if (error instanceof UsageError) throw error;
  return new Result({ ...errorOutput(error) }, EXIT_ERROR);
}

export async function ci(args: readonly string[]): Promise<Output | Result> {
  const [command, ...rest] = args;
  if (command === "wait") return wait(rest).catch(waitError);
  if (command === "listen") return listen(rest);
  throw usage(command ? `Unknown command: ci ${command}` : "Give a command: wait or listen.", [
    "Run `gh-axi ci wait [PR|commit|branch]`",
    "Run `gh-axi ci listen`",
  ]);
}
