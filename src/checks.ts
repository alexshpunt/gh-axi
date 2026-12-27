import type { CommandContext } from "./context.ts";
import { usage } from "./errors.ts";

export type CheckState = "passed" | "failed" | "pending" | "skipped";

export interface Check {
  readonly name: string;
  readonly state: CheckState;
  /** ID of the workflow run, if GitHub Actions made the check. */
  readonly run?: number;
  readonly cancelled: boolean;
}
export interface CommitChecks {
  readonly commit: string;
  readonly state: "none" | "pending" | "failed" | "passed";
  readonly checks: readonly Check[];
}

interface CheckNode {
  readonly name?: string;
  readonly status?: string;
  readonly conclusion?: string | null;
  readonly checkSuite?: {
    readonly workflowRun: {
      readonly databaseId: number;
      readonly workflow: { name: string };
    } | null;
  };
  readonly context?: string;
  readonly state?: string;
}
interface CheckSuite {
  readonly status: string;
  readonly conclusion: string | null;
  readonly workflowRun: {
    readonly databaseId: number;
    readonly workflow: { readonly name: string };
  } | null;
}
interface ChecksResponse {
  readonly repository: {
    readonly object: {
      readonly oid?: string;
      readonly checkSuites?: { readonly nodes: readonly CheckSuite[] };
      readonly statusCheckRollup?: {
        readonly contexts: {
          readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
          readonly nodes: readonly CheckNode[];
        };
      } | null;
    } | null;
  } | null;
}

const QUERY = `query($owner: String!, $name: String!, $commit: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    object(expression: $commit) {
      ... on Commit {
        oid
        checkSuites(first: 100) {
          nodes { status conclusion workflowRun { databaseId workflow { name } } }
        }
        statusCheckRollup {
          contexts(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes {
              ... on CheckRun {
                name status conclusion
                checkSuite { workflowRun { databaseId workflow { name } } }
              }
              ... on StatusContext { context state }
            }
          }
        }
      }
    }
  }
}`;

/** State of a finished or running check, from the names of GitHub. */
export function checkState(
  status: string | null | undefined,
  conclusion?: string | null,
): CheckState {
  const value = (conclusion || status || "").toLowerCase();
  if (value === "success" || value === "neutral") return "passed";
  if (value === "skipped") return "skipped";
  const failures = [
    "failure",
    "error",
    "cancelled",
    "timed_out",
    "action_required",
    "stale",
    "startup_failure",
  ];
  return failures.includes(value) ? "failed" : "pending";
}

export const isCancelled = (conclusion?: string | null) =>
  conclusion?.toLowerCase() === "cancelled";

/** Cancelled CI did not pass, but the agent must not look for a defect. */
export const CANCELLED = {
  cancelled: "CI was cancelled, for example because of a newer commit",
};

function toCheck(node: CheckNode): Check {
  if (node.context !== undefined)
    return { name: node.context, state: checkState(node.state), cancelled: false };
  const run = node.checkSuite?.workflowRun;
  return {
    name: run ? `${run.workflow.name} / ${node.name}` : (node.name ?? ""),
    state: checkState(node.status, node.conclusion),
    cancelled: isCancelled(node.conclusion),
    ...(run ? { run: run.databaseId } : {}),
  };
}

/**
 * Runs that GitHub leaves out of the checks: manual and scheduled runs, and runs that failed before
 * their first job. Only the newest run of a workflow counts, because it replaces the older ones.
 */
function runsWithoutChecks(suites: readonly CheckSuite[], checks: readonly Check[]): Check[] {
  const newest = new Map<string, Check & { run: number }>();
  for (const { status, conclusion, workflowRun } of suites) {
    if (!workflowRun) continue;
    const { databaseId: run, workflow } = workflowRun;
    if (run > (newest.get(workflow.name)?.run ?? 0))
      newest.set(workflow.name, {
        name: workflow.name,
        state: checkState(status, conclusion),
        cancelled: isCancelled(conclusion),
        run,
      });
  }
  const known = new Set(checks.map((check) => check.run));
  return [...newest.values()].filter((check) => !known.has(check.run));
}

/** Read every check and workflow run of a commit, branch or tag. */
export async function readChecks(context: CommandContext, commit: string): Promise<CommitChecks> {
  const { client, owner, name, repository } = context;
  const checks: Check[] = [];
  let suites: readonly CheckSuite[] = [];
  let oid = commit;
  let after: string | null = null;
  do {
    const data: ChecksResponse = await client.graphql(QUERY, { owner, name, commit, after });
    const found = data.repository?.object;
    if (!found?.oid)
      throw usage(`${repository} has no commit ${commit}.`, ["Push the commit first: `git push`"]);
    ({ oid } = found);
    suites = found.checkSuites?.nodes ?? [];
    const contexts = found.statusCheckRollup?.contexts;
    checks.push(...(contexts?.nodes ?? []).map(toCheck));
    after = contexts?.pageInfo.hasNextPage ? contexts.pageInfo.endCursor : null;
  } while (after);
  checks.push(...runsWithoutChecks(suites, checks));
  // A workflow run exists before its jobs. Other apps can keep an unused suite open for ever.
  const isRunning = suites.some((suite) => suite.workflowRun && suite.status !== "COMPLETED");
  const has = (state: CheckState) => checks.some((check) => check.state === state);
  const state =
    isRunning || has("pending")
      ? "pending"
      : has("failed")
        ? "failed"
        : checks.length > 0
          ? "passed"
          : "none";
  return { commit: oid, state, checks };
}

/** The checks as output: counts, and only the names that need attention. */
export function checksOutput({ state, checks }: CommitChecks): Record<string, unknown> {
  const count = (wanted: CheckState) => checks.filter((check) => check.state === wanted).length;
  const failed = checks.filter((check) => check.state === "failed");
  return {
    ci: state,
    ...(checks.length > 0
      ? {
          checks: `${count("passed")} passed, ${failed.length} failed, ${count("pending")} pending, ${count("skipped")} skipped`,
        }
      : {}),
    ...(state === "failed" && failed.every((check) => check.cancelled) ? CANCELLED : {}),
    ...(failed.length > 0
      ? { failed: failed.map((check) => ({ name: check.name, run: check.run ?? "" })) }
      : {}),
  };
}

/** Commands that show the logs of the failed runs. */
export function failedRunHelp({ checks }: CommitChecks): string[] {
  const runs = new Set(
    checks.filter((check) => check.state === "failed").map((check) => check.run),
  );
  return [...runs]
    .filter((run) => run !== undefined)
    .map((run) => `Run \`gh-axi run view ${run}\``);
}
