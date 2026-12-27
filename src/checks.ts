import type { CommandContext } from "./context.ts";
import { usage } from "./errors.ts";

export type CheckState = "passed" | "failed" | "pending" | "skipped";

export interface Check {
  readonly name: string;
  readonly state: CheckState;
  /** ID of the workflow run, if GitHub Actions made the check. */
  readonly run?: number;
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
interface ChecksResponse {
  readonly repository: {
    readonly object: {
      readonly oid?: string;
      readonly checkSuites?: {
        readonly nodes: readonly { readonly status: string; readonly workflowRun: object | null }[];
      };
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
        checkSuites(first: 100) { nodes { status workflowRun { databaseId } } }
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

function toCheck(node: CheckNode): Check {
  if (node.context !== undefined) return { name: node.context, state: checkState(node.state) };
  const run = node.checkSuite?.workflowRun;
  return {
    name: run ? `${run.workflow.name} / ${node.name}` : (node.name ?? ""),
    state: checkState(node.status, node.conclusion),
    ...(run ? { run: run.databaseId } : {}),
  };
}

/** Read every check of a commit, branch or tag. */
export async function readChecks(context: CommandContext, commit: string): Promise<CommitChecks> {
  const { client, owner, name, repository } = context;
  const checks: Check[] = [];
  let runningSuites = 0;
  let oid = commit;
  let after: string | null = null;
  do {
    const data: ChecksResponse = await client.graphql(QUERY, { owner, name, commit, after });
    const found = data.repository?.object;
    if (!found?.oid)
      throw usage(`${repository} has no commit ${commit}.`, ["Push the commit first: `git push`"]);
    ({ oid } = found);
    // A workflow run exists before its jobs. Other apps can keep an unused suite open for ever.
    runningSuites = (found.checkSuites?.nodes ?? []).filter(
      (suite) => suite.workflowRun && suite.status !== "COMPLETED",
    ).length;
    const contexts = found.statusCheckRollup?.contexts;
    checks.push(...(contexts?.nodes ?? []).map(toCheck));
    after = contexts?.pageInfo.hasNextPage ? contexts.pageInfo.endCursor : null;
  } while (after);
  const has = (state: CheckState) => checks.some((check) => check.state === state);
  const state =
    runningSuites > 0 || has("pending")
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
