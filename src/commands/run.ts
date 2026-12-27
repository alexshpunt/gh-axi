import { parseShared, positiveInteger } from "../arguments.ts";
import { checkState } from "../checks.ts";
import { type CommandContext, commandContext } from "../context.ts";
import { usage } from "../errors.ts";
import { GithubApiError } from "../github/client.ts";
import { age, cutText, type Output, PassThrough } from "../output.ts";

const LOG_LIMIT = 4000;
const MAX_LOGS = 3;

export interface WorkflowRun {
  readonly id: number;
  readonly name: string | null;
  readonly display_title: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly head_branch: string | null;
  readonly head_sha: string;
  readonly event: string;
  readonly created_at: string;
  readonly html_url: string;
}
interface Job {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly steps?: readonly { readonly name: string; readonly conclusion: string | null }[];
}

async function list(args: readonly string[]): Promise<Output> {
  const { values, positionals } = parseShared(args, {
    branch: { type: "string", short: "b" },
    commit: { type: "string", short: "c" },
    limit: { type: "string", short: "L" },
  });
  const limit = positiveInteger(values.limit, 20, "--limit");
  if (positionals.length > 0 || limit > 100) throw new PassThrough();
  const { client, repository } = await commandContext(args);
  const query = new URLSearchParams({ per_page: String(limit) });
  if (values.branch) query.set("branch", values.branch);
  if (values.commit) query.set("head_sha", values.commit);
  const { data } = await client.rest<{ total_count: number; workflow_runs: WorkflowRun[] }>(
    "GET",
    `/repos/${repository}/actions/runs?${query.toString()}`,
  );
  const runs = data.workflow_runs;
  return {
    repository,
    count:
      runs.length < data.total_count ? `${runs.length} of ${data.total_count}` : data.total_count,
    runs: runs.map((run) => ({
      id: run.id,
      workflow: run.name ?? "",
      state: checkState(run.status, run.conclusion),
      title: run.display_title,
      branch: run.head_branch ?? "",
      commit: run.head_sha.slice(0, 7),
      event: run.event,
      started: age(run.created_at),
    })),
    help: ["Run `gh-axi run view <id>`"],
  };
}

/** The part of a log that ends at its last error, without times and colors. */
function relevantLog(log: string): string {
  const lines = log
    // oxlint-disable-next-line no-control-regex -- remove the colors of the log
    .replaceAll(/\x1b\[[0-9;]*[A-Za-z]/gu, "")
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /u, ""));
  const lastError = lines.findLastIndex((line) => line.startsWith("##[error]"));
  return (lastError < 0 ? lines : lines.slice(0, lastError + 1)).join("\n").trim();
}

async function failedLog({ client, repository }: CommandContext, job: Job) {
  try {
    const { bytes } = await client.request(
      "GET",
      `/repos/${repository}/actions/jobs/${job.id}/logs`,
    );
    const { text, full } = await cutText(
      relevantLog(new TextDecoder().decode(bytes)),
      LOG_LIMIT,
      "end",
    );
    return { job: job.name, log: text, ...(full ? { full_log: full } : {}) };
  } catch (error) {
    // GitHub deletes old logs. The result of the job is still useful.
    if (error instanceof GithubApiError && (error.status === 404 || error.status === 410))
      return { job: job.name, log: "GitHub has no log for this job." };
    throw error;
  }
}

async function view(args: readonly string[]): Promise<Output> {
  const { positionals } = parseShared(args, { "log-failed": { type: "boolean" } });
  const id = /(?:^|\/runs\/)(\d+)/u.exec(positionals[0] ?? "")?.[1];
  if (!id) throw usage("Give the ID of a run.", ["Run `gh-axi run`"]);
  const context = await commandContext(args);
  const { client, repository } = context;
  const route = `/repos/${repository}/actions/runs/${id}`;
  const { data: run } = await client.rest<WorkflowRun>("GET", route);
  const jobs: Job[] = [];
  let next: string | undefined = `${route}/jobs?per_page=100`;
  while (next) {
    const page: { data: { jobs: Job[] }; next?: string } = await client.rest("GET", next);
    jobs.push(...page.data.jobs);
    ({ next } = page);
  }
  const failed = jobs.filter((job) => checkState(job.status, job.conclusion) === "failed");
  const state = checkState(run.status, run.conclusion);
  return {
    run: run.id,
    workflow: run.name ?? "",
    title: run.display_title,
    state,
    branch: run.head_branch ?? "",
    commit: run.head_sha,
    url: run.html_url,
    jobs: jobs.map((job) => ({
      id: job.id,
      name: job.name,
      state: checkState(job.status, job.conclusion),
      failed_step:
        job.steps?.find((step) => checkState(null, step.conclusion) === "failed")?.name ?? "",
    })),
    ...(failed.length > 0
      ? { logs: await Promise.all(failed.slice(0, MAX_LOGS).map((job) => failedLog(context, job))) }
      : {}),
    help: [
      ...(state === "pending" ? [`Run \`gh-axi ci wait --run ${id}\` in the background`] : []),
      ...failed.slice(MAX_LOGS).map((job) => `Run \`gh-axi run view --log --job ${job.id}\``),
      "Run `gh-axi run`",
    ],
  };
}

export async function run(args: readonly string[]): Promise<Output> {
  const [command, ...rest] = args;
  if (!command || (command.startsWith("-") && command !== "--help")) return list(args);
  if (command === "list") return list(rest);
  if (command === "view") return view(rest);
  throw new PassThrough();
}
