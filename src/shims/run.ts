import { spawn } from "node:child_process";
import { constants } from "node:os";
import path from "node:path";
import type { GithubIdentity } from "../accounts/types.ts";
import { findRepository, selectedAccess } from "../context.ts";
import { errorOutput } from "../errors.ts";
import { checkoutRepository, gitGlobalOptions, parseRepository } from "../repository.ts";
import { readSettings } from "../settings.ts";
import { approveCommand } from "../text-gate.ts";
import { isWindows, programCall } from "../windows.ts";
import { enterShim, findExecutable, shimDirectory } from "./executable.ts";

/** Set for the `gh` that the rerun gate starts, so the shim does not ask the gate again. */
const GATE_PASSED = "GH_AXI_GATE_PASSED";
const MAX_CREDENTIAL_REQUEST = 4096;
/** On these hosts Git must not use the login of the user. */
const GIT_HOSTS = ["github.com", "gist.github.com"];

/**
 * Run a program in place of this process: same streams, signals and exit code. `input` replaces a
 * standard input that this process has read already.
 */
function forward(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  input?: Buffer,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const stdin = input === undefined ? "inherit" : "pipe";
    const program = programCall(command, args);
    const child = spawn(program.command, program.args, {
      ...program.options,
      env,
      stdio: [stdin, "inherit", "inherit"],
    });
    // A program can end before it has read everything.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      // On Windows a key such as Ctrl+C reaches the child itself, and `kill` would not let it clean up.
      process.on(signal, () => isWindows || child.kill(signal));
    child.on("error", reject);
    child.on("exit", (code, signal) =>
      resolve(code ?? 128 + (signal ? constants.signals[signal] : 0)),
    );
  });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function gitEnvironment(identity: GithubIdentity): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GH_TOKEN: "",
    GITHUB_TOKEN: "",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
}

/** Options of `git` for the identity and the login of the selected account. */
function gitOptions(identity: GithubIdentity): string[] {
  const helper = path.join(shimDirectory, "git-credential-gh-axi");
  const command = `!${shellQuote(process.execPath)} ${shellQuote(helper)}`;
  const settings = [
    ...GIT_HOSTS.flatMap((host) => [
      // The empty value removes the helpers of the user.
      `credential.https://${host}.helper=`,
      `credential.https://${host}.helper=${command}`,
      `credential.https://${host}.username=x-access-token`,
      // The helper selects the account by the repository in the path.
      `credential.https://${host}.useHttpPath=true`,
      `http.https://${host}.extraHeader=`,
      `url.https://${host}/.insteadOf=git@${host}:`,
      `url.https://${host}/.insteadOf=ssh://git@${host}/`,
    ]),
    `user.name=${identity.name}`,
    `user.email=${identity.email}`,
  ];
  return settings.flatMap((setting) => ["-c", setting]);
}

/** `git` with the identity and the credentials of the selected account. */
export async function runGit(args: readonly string[]): Promise<number> {
  const git = findExecutable("git");
  const given = gitGlobalOptions(args);
  const { identity } = (await selectedAccess(checkoutRepository(git, given))).account;
  // Git uses the last setting, and `gh repo clone` gives its own login helper with `-c`.
  const all = [...given, ...gitOptions(identity), ...args.slice(given.length)];
  return forward(git, all, gitEnvironment(identity));
}

/** `gh` with the token of the selected account. */
export async function runGh(args: readonly string[]): Promise<number> {
  const words = args.filter((arg) => !arg.startsWith("-"));
  if (words[0] === "auth" && words[1] !== "status")
    throw new Error(
      "gh-axi manages the GitHub login. Run `gh-axi status` to see the account. Only the user can change it.",
    );
  const { rerunGate } = await readSettings();
  const gh = findExecutable("gh", rerunGate);
  const repository = findRepository(args);
  const token = await (await selectedAccess(repository)).getToken();
  const input = await approveCommand(args, repository, token);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GH_TOKEN: token,
    GITHUB_TOKEN: token,
    GH_PROMPT_DISABLED: "1",
  };
  delete env[GATE_PASSED];
  // The gate itself decides which of these commands start a rerun.
  const needsGate =
    rerunGate && !process.env[GATE_PASSED] && args.some((arg) => /rerun/iu.test(arg));
  return needsGate
    ? forward(rerunGate, args, { ...env, [GATE_PASSED]: "1" }, input)
    : forward(gh, args, env, input);
}

/** The credential protocol of Git. It gives a token only for the hosts of GitHub. */
export async function runCredentialHelper(args: readonly string[]): Promise<number> {
  if (args[0] !== "get") return 0;
  let input = "";
  for await (const chunk of process.stdin) {
    input += String(chunk);
    if (input.length > MAX_CREDENTIAL_REQUEST)
      throw new Error("The credential request is too long.");
  }
  const fields = new Map(
    input.split("\n").map((line) => {
      const separator = line.indexOf("=");
      return [line.slice(0, separator), line.slice(separator + 1)] as const;
    }),
  );
  if (fields.get("protocol") !== "https" || !GIT_HOSTS.includes(fields.get("host") ?? "")) return 0;
  try {
    const route = fields.get("path");
    const repository = route ? parseRepository(route.split("/").slice(0, 2).join("/")) : undefined;
    const token = await (await selectedAccess(repository)).getToken();
    process.stdout.write(`username=x-access-token\npassword=${token}\n\n`);
    return 0;
  } catch (error) {
    // Without `quit` Git asks the next source, which can be the login of the user.
    process.stdout.write("quit=1\n\n");
    throw error;
  }
}

/** Run a shim and show its own failures as Git and gh do. */
export async function runShim(
  name: string,
  run: (args: readonly string[]) => Promise<number>,
): Promise<void> {
  try {
    enterShim(name);
    process.exitCode = await run(process.argv.slice(2));
  } catch (error) {
    const { error: text, help = [] } = errorOutput(error);
    process.stderr.write(`gh-axi ${name}: ${[text, ...help].join("\n")}\n`);
    process.exitCode = 1;
  }
}
