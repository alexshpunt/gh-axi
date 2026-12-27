import { parseShared, positiveInteger } from "../arguments.ts";
import { checksOutput, checkState, failedRunHelp, readChecks } from "../checks.ts";
import { type CommandContext, commandContext } from "../context.ts";
import { usage } from "../errors.ts";
import { GithubApiError } from "../github/client.ts";
import { currentBranch, pushRepository } from "../git.ts";
import { age, cutText, type Output, PassThrough, type TextBlock } from "../output.ts";
import { issueNumber } from "../repository.ts";
import { editBody, readBody } from "./body.ts";

const BODY_LIMIT = 4000;
const COMMENT_LIMIT = 2000;
const STATES: Readonly<Record<string, readonly string[]>> = {
  open: ["OPEN"],
  closed: ["CLOSED"],
  merged: ["MERGED"],
  all: ["OPEN", "CLOSED", "MERGED"],
};

/** Find the number of a PR from a number, a URL, a branch, or the current branch. */
export async function findPullRequest(
  { client, owner, name, repository }: CommandContext,
  target: string | undefined,
): Promise<number> {
  const number = issueNumber(target);
  if (number) return number;
  const [, targetOwner, targetBranch] = /^(?:([^:/]+):)?(.+)$/u.exec(target ?? "") ?? [];
  const branch = targetBranch ?? currentBranch();
  // A fork can have a branch with the same name, such as `main`. Its PR must not be selected.
  const headOwner =
    targetOwner ?? (targetBranch ? undefined : pushRepository(branch)?.split("/")[0]) ?? owner;
  const data = await client.graphql<{
    repository: {
      pullRequests: {
        nodes: { number: number; state: string; headRepositoryOwner: { login: string } | null }[];
      };
    };
  }>(
    `query($owner: String!, $name: String!, $branch: String!) {
      repository(owner: $owner, name: $name) {
        pullRequests(headRefName: $branch, first: 20, orderBy: { field: CREATED_AT, direction: DESC }) {
          nodes { number state headRepositoryOwner { login } }
        }
      }
    }`,
    { owner, name, branch },
  );
  const nodes = data.repository.pullRequests.nodes.filter(
    (node) => node.headRepositoryOwner?.login.toLowerCase() === headOwner.toLowerCase(),
  );
  const found = nodes.find((node) => node.state === "OPEN") ?? nodes[0];
  if (!found)
    throw usage(`${repository} has no PR for the branch ${branch}.`, [
      "Run `gh-axi pr create --title '<title>' --body '<text>'`",
      "Run `gh-axi pr`",
    ]);
  return found.number;
}

interface ListedPullRequest {
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  headRefName: string;
  updatedAt: string;
  reviewDecision: string | null;
  author: { login: string } | null;
  commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
}

async function list(args: readonly string[]): Promise<Output> {
  const { values, positionals } = parseShared(args, {
    limit: { type: "string", short: "L" },
    state: { type: "string", short: "s" },
  });
  const state = values.state ?? "open";
  const states = STATES[state];
  const limit = positiveInteger(values.limit, 30, "--limit");
  if (positionals.length > 0 || !states || limit > 100) throw new PassThrough();
  const { client, owner, name, repository } = await commandContext(args);
  const data = await client.graphql<{
    repository: { pullRequests: { totalCount: number; nodes: ListedPullRequest[] } };
  }>(
    `query($owner: String!, $name: String!, $limit: Int!, $states: [PullRequestState!]) {
      repository(owner: $owner, name: $name) {
        pullRequests(first: $limit, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
          totalCount
          nodes {
            number title state isDraft headRefName updatedAt reviewDecision
            author { login }
            commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
          }
        }
      }
    }`,
    { owner, name, limit, states },
  );
  const { totalCount, nodes } = data.repository.pullRequests;
  return {
    repository,
    count: nodes.length < totalCount ? `${nodes.length} of ${totalCount}` : totalCount,
    pulls: nodes.map((pull) => {
      const rollup = pull.commits.nodes[0]?.commit.statusCheckRollup;
      return {
        number: pull.number,
        title: pull.title,
        state: pull.isDraft ? "draft" : pull.state.toLowerCase(),
        ci: rollup ? checkState(rollup.state) : "none",
        review: pull.reviewDecision?.toLowerCase() ?? "none",
        branch: pull.headRefName,
        author: pull.author?.login ?? "ghost",
        updated: age(pull.updatedAt),
      };
    }),
    help: nodes.length > 0 ? ["Run `gh-axi pr view <number>`"] : ["Run `gh-axi pr --state all`"],
  };
}

interface Remark {
  author: { login: string } | null;
  body: string;
}
/** Older comments are available through the API. */
const SHOWN_COMMENTS = 20;
interface ViewedPullRequest {
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  url: string;
  body: string;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  mergeable: string;
  reviewDecision: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  author: { login: string } | null;
  comments: { totalCount: number; nodes: (Remark & { createdAt: string })[] };
  reviews: { totalCount: number; nodes: (Remark & { state: string })[] };
  reviewThreads: {
    totalCount: number;
    nodes: {
      id: string;
      isResolved: boolean;
      path: string;
      line: number | null;
      comments: { nodes: (Remark & { databaseId: number })[] };
    }[];
  };
}

async function remark(title: string, entry: Remark): Promise<TextBlock> {
  const { text, full } = await cutText(entry.body, COMMENT_LIMIT);
  const by = `${title} ${entry.author?.login ?? "ghost"}`;
  return { title: full ? `${by} (cut, complete text in ${full})` : by, text };
}

const threadPlace = ({ path, line }: { path: string; line: number | null }) =>
  line ? `${path}:${line}` : path;

/** Comments, reviews with text, and open review threads. */
function discussion(pull: ViewedPullRequest): Promise<TextBlock[]> {
  return Promise.all([
    ...pull.comments.nodes.map((entry) => remark(`comment ${age(entry.createdAt)} ago by`, entry)),
    ...pull.reviews.nodes
      .filter((review) => review.body)
      .map((review) => remark(`review (${review.state.toLowerCase()}) by`, review)),
    ...openThreads(pull).flatMap((thread) =>
      thread.comments.nodes.map((entry) => remark(`${threadPlace(thread)} by`, entry)),
    ),
  ]);
}

function openThreads(pull: ViewedPullRequest) {
  return pull.reviewThreads.nodes.filter((thread) => !thread.isResolved);
}

function discussionHelp(pull: ViewedPullRequest, repository: string): string[] {
  return [
    ...(pull.comments.totalCount > pull.comments.nodes.length
      ? [
          `Run \`gh-axi api repos/${repository}/issues/${pull.number}/comments --paginate\` for all comments`,
        ]
      : []),
    ...(openThreads(pull).length > 0
      ? [
          `Run \`gh-axi api repos/${repository}/pulls/${pull.number}/comments/<reply_to>/replies -f body='<text>'\` to answer in a thread`,
          `Run \`gh-axi api graphql -f query='mutation { resolveReviewThread(input: {threadId: "<thread>"}) { thread { isResolved } } }'\` to resolve a thread`,
        ]
      : []),
  ];
}

async function view(args: readonly string[]): Promise<Output> {
  const { values, positionals } = parseShared(args, { comments: { type: "boolean", short: "c" } });
  const context = await commandContext(args);
  const { client, owner, name, repository } = context;
  const number = await findPullRequest(context, positionals[0]);
  const data = await client.graphql<{ repository: { pullRequest: ViewedPullRequest } }>(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          number title state isDraft url body headRefName baseRefName headRefOid mergeable
          reviewDecision additions deletions changedFiles
          author { login }
          comments(last: ${SHOWN_COMMENTS}) { totalCount nodes { author { login } createdAt body } }
          reviews(last: 50) { totalCount nodes { author { login } state body } }
          reviewThreads(last: 100) {
            totalCount
            nodes {
              id isResolved path line
              comments(first: 30) { nodes { databaseId author { login } body } }
            }
          }
        }
      }
    }`,
    { owner, name, number },
  );
  const pull = data.repository.pullRequest;
  const checks = await readChecks(context, pull.headRefOid);
  const threads = openThreads(pull);
  const body = await cutText(pull.body, BODY_LIMIT);
  const isOpen = pull.state === "OPEN";
  return {
    number,
    title: pull.title,
    state: isOpen && pull.isDraft ? "draft" : pull.state.toLowerCase(),
    url: pull.url,
    author: pull.author?.login ?? "ghost",
    branch: `${pull.headRefName} -> ${pull.baseRefName}`,
    commit: pull.headRefOid,
    changes: `+${pull.additions} -${pull.deletions} in ${pull.changedFiles} files`,
    ...(isOpen
      ? { conflicts: { MERGEABLE: "no", CONFLICTING: "yes" }[pull.mergeable] ?? "unknown" }
      : {}),
    review: pull.reviewDecision?.toLowerCase() ?? "none",
    ...checksOutput(checks),
    discussion: `${pull.comments.totalCount} comments, ${pull.reviews.totalCount} reviews, ${threads.length} open threads`,
    ...(body.full ? { full_body: body.full } : {}),
    ...(values.comments && threads.length > 0
      ? {
          open_threads: threads.map((thread) => ({
            file: threadPlace(thread),
            reply_to: thread.comments.nodes[0]?.databaseId ?? "",
            thread: thread.id,
          })),
        }
      : {}),
    texts: [
      ...(body.text ? [{ title: "body", text: body.text }] : []),
      ...(values.comments ? await discussion(pull) : []),
    ],
    help: [
      ...failedRunHelp(checks),
      ...(checks.state === "pending" ? [`Run \`gh-axi ci wait ${number}\` in the background`] : []),
      ...(values.comments
        ? discussionHelp(pull, repository)
        : pull.comments.totalCount + pull.reviews.totalCount + threads.length > 0
          ? [`Run \`gh-axi pr view ${number} --comments\``]
          : []),
      `Run \`gh-axi pr diff ${number}\``,
      ...(isOpen && checks.state !== "failed"
        ? [`Run \`gh-axi pr merge ${number} --squash -R ${repository}\``]
        : []),
    ],
  };
}

async function create(args: readonly string[]): Promise<Output> {
  const { values, positionals } = parseShared(args, {
    title: { type: "string", short: "t" },
    body: { type: "string", short: "b" },
    "body-file": { type: "string", short: "F" },
    base: { type: "string", short: "B" },
    head: { type: "string", short: "H" },
    draft: { type: "boolean", short: "d" },
  });
  if (!values.title || positionals.length > 0)
    throw usage("Give the title.", ["Run `gh-axi pr create --title '<title>' --body-file <file>`"]);
  const { client, repository } = await commandContext(args);
  const branch = values.head ?? currentBranch();
  const source = values.head ? undefined : pushRepository(branch);
  const isFork = source !== undefined && source.toLowerCase() !== repository.toLowerCase();
  const head = isFork ? `${source.split("/")[0]}:${branch}` : branch;
  const base =
    values.base ??
    (await client.rest<{ default_branch: string }>("GET", `/repos/${repository}`)).data
      .default_branch;
  const body = values["body-file"] ? await readBody(values["body-file"]) : (values.body ?? "");
  try {
    const { data } = await client.rest<{ number: number; html_url: string }>(
      "POST",
      `/repos/${repository}/pulls`,
      { title: values.title, head, base, body, draft: values.draft ?? false },
    );
    return {
      created: `#${data.number}`,
      url: data.html_url,
      branch: `${head} -> ${base}`,
      help: [`Run \`gh-axi ci wait ${data.number}\` in the background`],
    };
  } catch (error) {
    if (error instanceof GithubApiError && error.status === 422)
      throw usage(`GitHub refused the PR: ${error.detail ?? "no reason"}`, [
        `Run \`git push -u origin ${branch}\` if the branch is not on GitHub`,
        `Run \`gh-axi pr view ${branch}\` if the PR exists`,
      ]);
    throw error;
  }
}

async function merge(args: readonly string[]): Promise<Output> {
  const { values, positionals } = parseShared(args, {
    squash: { type: "boolean", short: "s" },
    merge: { type: "boolean", short: "m" },
    rebase: { type: "boolean", short: "r" },
    "delete-branch": { type: "boolean", short: "d" },
  });
  const methods = (["squash", "merge", "rebase"] as const).filter((method) => values[method]);
  if (methods.length !== 1)
    throw usage("Select one of --squash, --merge and --rebase.", [
      "Run `gh-axi pr merge 12 --squash`",
    ]);
  const context = await commandContext(args);
  const { client, repository } = context;
  const number = await findPullRequest(context, positionals[0]);
  const route = `/repos/${repository}/pulls/${number}`;
  const { data: pull } = await client.rest<{
    head: { sha: string; ref: string; repo: { full_name: string } | null };
  }>("GET", route);
  let commit: string;
  try {
    // The commit makes GitHub refuse the merge if somebody pushed in the meantime.
    const { data } = await client.rest<{ sha: string }>("PUT", `${route}/merge`, {
      merge_method: methods[0],
      sha: pull.head.sha,
    });
    commit = data.sha;
  } catch (error) {
    if (error instanceof GithubApiError && (error.status === 405 || error.status === 409))
      throw usage(`GitHub refused the merge: ${error.detail ?? "no reason"}`, [
        `Run \`gh-axi pr view ${number}\``,
      ]);
    throw error;
  }
  const isOwnBranch = pull.head.repo?.full_name.toLowerCase() === repository.toLowerCase();
  return {
    merged: `#${number}`,
    commit,
    ...(values["delete-branch"] && isOwnBranch
      ? { branch: await deleteBranch(context, pull.head.ref) }
      : {}),
    help: [`Run \`gh-axi ci wait ${commit} -R ${repository}\` in the background`],
  };
}

async function deleteBranch(
  { client, repository }: CommandContext,
  branch: string,
): Promise<string> {
  try {
    const ref = branch.split("/").map(encodeURIComponent).join("/");
    await client.rest("DELETE", `/repos/${repository}/git/refs/heads/${ref}`);
    return `${branch} deleted on GitHub`;
  } catch (error) {
    // GitHub can delete the branch itself after a merge. The merge is done in each case.
    if (error instanceof GithubApiError && (error.status === 422 || error.status === 404))
      return `${branch} was already deleted on GitHub`;
    return `${branch} is still on GitHub: ${error instanceof GithubApiError ? (error.detail ?? error.code) : "unknown error"}`;
  }
}

export async function pr(args: readonly string[]): Promise<Output> {
  const [command, ...rest] = args;
  if (!command || (command.startsWith("-") && command !== "--help")) return list(args);
  switch (command) {
    case "list":
      return list(rest);
    case "view":
      return view(rest);
    case "create":
      return create(rest);
    case "merge":
      return merge(rest);
    case "edit":
      return editBody("pr", rest);
    default:
      throw new PassThrough();
  }
}
