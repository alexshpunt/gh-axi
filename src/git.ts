import { spawnSync } from "node:child_process";
import { usage } from "./errors.ts";
import { parseRepository } from "./repository.ts";
import { findExecutable, questionEnvironment } from "./shims/executable.ts";
import { programCall } from "./windows.ts";

function git(...args: readonly string[]): string | undefined {
  const program = programCall(findExecutable("git"), args);
  const result = spawnSync(program.command, program.args, {
    ...program.options,
    env: questionEnvironment(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
}

export function currentBranch(): string {
  const branch = git("branch", "--show-current");
  if (!branch) throw usage("No branch is checked out here.", ["Name the PR, commit or branch"]);
  return branch;
}

export function currentCommit(): string {
  const commit = git("rev-parse", "HEAD");
  if (!commit) throw usage("This folder has no commit.", ["Name the PR, commit or branch"]);
  return commit;
}

/** The repository that the current branch is pushed to. In a fork it is not the base repository. */
export function pushRepository(branch: string): string | undefined {
  const remote = git("config", "--get", `branch.${branch}.remote`) ?? "origin";
  // `gh pr checkout` saves the URL of a fork in place of the name of a remote.
  const url = git("remote", "get-url", "--push", remote) ?? remote;
  return url.includes("github.com") ? parseRepository(url) : undefined;
}
