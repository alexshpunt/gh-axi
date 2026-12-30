import { spawnSync } from "node:child_process";
import { repositoryKey } from "./accounts/store.ts";
import { usage } from "./errors.ts";
import { questionEnvironment } from "./shims/executable.ts";
import { programCall } from "./windows.ts";

/** Flags without a value. After any other flag, an argument is the value of that flag. */
const SWITCHES = new Set([
  "--comments",
  "-c",
  "--web",
  "-w",
  "--squash",
  "-s",
  "--merge",
  "-m",
  "--rebase",
  "-r",
  "--delete-branch",
  "-d",
  "--draft",
  "--log",
  "--log-failed",
  "--approve",
  "-a",
  "--request-changes",
  "--comment",
  "--admin",
  "--auto",
  "--disable-auto",
  "--force",
  "-f",
  "--detach",
  "--name-only",
  "--patch",
  "--required",
  "--watch",
  "--undo",
  "--yes",
]);

/** The order in which `gh` prefers remotes when none is marked as the base repository. */
const REMOTE_ORDER = ["upstream", "github", "origin"];
/** Options of `git` before the command that take the next argument as their value. */
const GIT_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--attr-source",
]);
/** `git` treats these options as a command. */
const GIT_COMMAND_OPTIONS = new Set(["--version", "-v", "--help", "-h"]);

/** `owner/repo` of a GitHub URL or a `[github.com/]owner/repo` name, or undefined. */
export function parseRepository(value: string): string | undefined {
  const match =
    /^(?:(?:https?|ssh|git):\/\/(?:[^@/]*@)?(?:www\.)?github\.com(?::\d+)?\/|(?:[^@/:]+@)?github\.com[:/])?([^/]+)\/([^/?#]+)(\/.*)?(?:[?#].*)?$/iu.exec(
      value,
    );
  if (!match?.[1] || !match[2]) return undefined;
  // Only a URL can have more path segments, such as /pull/12.
  if (match[3] && !/github\.com[:/]/iu.test(value)) return undefined;
  const name = `${match[1]}/${match[2].replace(/\.git$/u, "")}`;
  return repositoryKey(name) && name;
}

/** A wrong name must not select the repository of the current folder. */
function requireRepository(value: string): string {
  const repository = parseRepository(value);
  if (repository) return repository;
  throw usage(`"${value}" is not a repository on github.com.`, ["Use `-R <owner>/<repo>`"]);
}

/** The number of an issue or a PR from `12`, `#12` or its URL. A branch such as `fix-12` has none. */
export function issueNumber(target: string | undefined): number | undefined {
  const match = /^#?(\d+)$|\/(?:pull|issues)\/(\d+)/u.exec(target ?? "");
  return match ? Number(match[1] ?? match[2]) : undefined;
}

/** The options of a `git` command line before the command. They select the repository. */
export function gitGlobalOptions(args: readonly string[]): string[] {
  let index = 0;
  for (let arg = args[0]; arg?.startsWith("-") && !GIT_COMMAND_OPTIONS.has(arg); arg = args[index])
    index += GIT_VALUE_OPTIONS.has(arg) ? 2 : 1;
  return args.slice(0, index);
}

/** The GitHub repository of a checkout: the base repository that `gh` would select. */
export function checkoutRepository(
  git: string,
  globalOptions: readonly string[] = [],
  cwd = process.cwd(),
): string | undefined {
  const program = programCall(git, [
    ...globalOptions,
    "config",
    "--get-regexp",
    "^remote\\..*\\.(url|gh-resolved)$",
  ]);
  const result = spawnSync(program.command, program.args, {
    ...program.options,
    cwd,
    env: questionEnvironment(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const remotes = new Map<string, { repository?: string; base?: string }>();
  for (const line of (result.stdout ?? "").split("\n")) {
    const match = /^remote\.(.+)\.(url|gh-resolved) (.+)$/u.exec(line);
    const [, name, key, value] = match ?? [];
    if (!name || !value) continue;
    const remote = remotes.get(name) ?? {};
    if (key === "url")
      remote.repository ??= value.includes("github.com") ? parseRepository(value) : undefined;
    else remote.base = value;
    remotes.set(name, remote);
  }
  const onGithub = [...remotes].filter(([, remote]) => remote.repository);
  for (const [, remote] of onGithub) {
    if (remote.base === "base") return remote.repository;
    if (remote.base) return parseRepository(remote.base);
  }
  const preferred = REMOTE_ORDER.map((name) => remotes.get(name)?.repository).find(Boolean);
  return preferred ?? onGithub[0]?.[1].repository;
}

/** The repository that a `gh` command line names itself, or undefined if it uses the checkout. */
export function argumentRepository(args: readonly string[]): string | undefined {
  for (const [index, arg] of args.entries()) {
    const value =
      arg === "-R" || arg === "--repo"
        ? args[index + 1]
        : (/^(?:--repo=|-R=?)(.+)$/u.exec(arg)?.[1] ?? undefined);
    if (value) return requireRepository(value);
  }
  const command = args.find((arg) => !arg.startsWith("-"));
  for (const [index, arg] of args.entries()) {
    if (command === "api") {
      const route = /^(?:https:\/\/api\.github\.com)?\/?repos\/([^/{}]+\/[^/?{}]+)/u.exec(arg)?.[1];
      if (route) return parseRepository(route);
      continue;
    }
    // A URL in a text, such as a body, does not select the repository.
    const previous = args[index - 1];
    if (previous?.startsWith("-") && !SWITCHES.has(previous)) continue;
    if (/^https:\/\/github\.com\//u.test(arg)) return parseRepository(arg);
    else if (command === "repo" && !arg.startsWith("-")) {
      const repository = parseRepository(arg);
      if (repository) return repository;
    }
  }
  return process.env.GH_REPO ? parseRepository(process.env.GH_REPO) : undefined;
}
