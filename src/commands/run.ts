import { parseShared, positiveInteger } from "../arguments.ts";
import { CANCELLED, checkState, isCancelled } from "../checks.ts";
import { type CommandContext, commandContext } from "../context.ts";
import { usage } from "../errors.ts";
import { GithubApiError } from "../github/client.ts";
import { failedStepLog, logKey, plainLog } from "../log.ts";
import { age, type Output, PassThrough, saveFull } from "../output.ts";

const LOG_LIMIT = 4000;
/** Different logs in one output. */
const MAX_LOGS = 3;
const MAX_DOWNLOADS = 10;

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
  readonly run_id: number;
  readonly steps?: readonly {
    readonly name: string;
    readonly conclusion: string | null;
    readonly started_at?: string | null;
  }[];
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

const jobState = (job: Job) => checkState(job.status, job.conclusion);
const failedStep = (job: Job) =>
  job.steps?.find((step) => checkState(null, step.conclusion) === "failed");

/** The useful part of the log of a job, and the path of the complete log. */
async function readLog({ client, repository }: CommandContext, job: Job) {
  try {
    const { bytes } = await client.request(
      "GET",
      `/repos/${repository}/actions/jobs/${job.id}/logs`,
    );
    const log = new TextDecoder().decode(bytes);
    const complete = plainLog(log);
    const text =
      jobState(job) === "failed" ? failedStepLog(log, failedStep(job)?.started_at) : complete;
    return { text: cutLog(text), file: await saveFull(complete) };
  } catch (error) {
    // GitHub deletes old logs. The result of the job is still useful.
    if (error instanceof GithubApiError && (error.status === 404 || error.status === 410))
      return { text: "GitHub has no log for this job.", file: "" };
    if (error instanceof GithubApiError && error.code === "GH_RESPONSE_TOO_LARGE")
      return { text: "The log is too large for gh-axi.", file: "" };
    throw error;
  }
}

/** The end of a log, from a complete line. */
function cutLog(text: string): string {
  if (text.length <= LOG_LIMIT) return text;
  const end = text.slice(-LOG_LIMIT);
  return `[start of the log is cut]\n${end.slice(end.indexOf("\n") + 1)}`;
}

async function viewJob(context: CommandContext, id: string): Promise<Output> {
  const { data: job } = await context.client.rest<Job>(
    "GET",
    `/repos/${context.repository}/actions/jobs/${id}`,
  );
  const state = jobState(job);
  const log = state === "pending" ? undefined : await readLog(context, job);
  return {
    job: job.id,
    name: job.name,
    state,
    ...(state === "failed" ? { failed_step: failedStep(job)?.name ?? "" } : {}),
    run: job.run_id,
    ...(log?.file ? { full_log: log.file } : {}),
    texts: log ? [{ title: "log", text: log.text }] : [],
    help:
      state === "pending" ? [`Run \`gh-axi ci wait --run ${job.run_id}\` in the background`] : [],
  };
}

/** One text for the jobs that failed in the same step with the same log. */
function groupLogs(logs: readonly { job: Job; text: string }[]) {
  const groups = new Map<string, { job: Job; text: string; others: string[] }>();
  for (const { job, text } of logs) {
    const key = `${failedStep(job)?.name}\n${logKey(text)}`;
    const group = groups.get(key);
    if (group) group.others.push(job.name);
    else groups.set(key, { job, text, others: [] });
  }
  return [...groups.values()];
}

async function view(args: readonly string[]): Promise<Output> {
  const { values, positionals } = parseShared(args, {
    "log-failed": { type: "boolean" },
    log: { type: "boolean" },
    job: { type: "string", short: "j" },
  });
  if (values.job) return viewJob(await commandContext(args), values.job);
  if (values.log) throw new PassThrough();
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
  const inState = (state: string) => jobs.filter((job) => jobState(job) === state);
  const failed = inState("failed");
  const pending = inState("pending");
  const logs = await Promise.all(
    failed.slice(0, MAX_DOWNLOADS).map(async (job) => ({ job, ...(await readLog(context, job)) })),
  );
  const groups = groupLogs(logs);
  const notShown = [
    ...groups.slice(MAX_LOGS).map((group) => group.job),
    ...failed.slice(MAX_DOWNLOADS),
  ];
  const state = checkState(run.status, run.conclusion);
  return {
    run: run.id,
    workflow: run.name ?? "",
    title: run.display_title,
    state,
    ...(isCancelled(run.conclusion) ? CANCELLED : {}),
    branch: run.head_branch ?? "",
    commit: run.head_sha,
    url: run.html_url,
    jobs: `${inState("passed").length} passed, ${failed.length} failed, ${pending.length} pending, ${inState("skipped").length} skipped`,
    ...(failed.length > 0
      ? {
          failed: failed.map((job, index) => ({
            id: job.id,
            name: job.name,
            step: failedStep(job)?.name ?? "",
            full_log: logs[index]?.file ?? "",
          })),
        }
      : {}),
    ...(pending.length > 0
      ? { pending: pending.map((job) => ({ id: job.id, name: job.name })) }
      : {}),
    texts: groups.slice(0, MAX_LOGS).map(({ job, text, others }) => ({
      title: `log of ${job.name}${others.length > 0 ? ` (the same in ${others.join(", ")})` : ""}`,
      text,
    })),
    help: [
      ...(state === "pending" ? [`Run \`gh-axi ci wait --run ${id}\` in the background`] : []),
      ...notShown.map((job) => `Run \`gh-axi run view --job ${job.id}\``),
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
