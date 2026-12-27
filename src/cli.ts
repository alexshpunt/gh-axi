import { encode } from "@toon-format/toon";
import { accounts } from "./commands/accounts.ts";
import { api } from "./commands/api.ts";
import { ci } from "./commands/ci.ts";
import { issue } from "./commands/issue.ts";
import { pr } from "./commands/pr.ts";
import { run } from "./commands/run.ts";
import { status } from "./commands/status.ts";
import { errorOutput } from "./errors.ts";
import { type Command, PassThrough, Result } from "./output.ts";
import { runGh } from "./shims/run.ts";

const DESCRIPTION = "GitHub for agents, under the account that the user selected";
const HELP = `usage: gh-axi <command> [args] [flags]
${DESCRIPTION}. All other commands and flags go to \`gh\`.

commands:
  status                        the active account and repository
  pr [list]                     open PRs with their CI state
  pr view [number|branch]       one PR: state, failed checks, body; --comments
  pr create --title <text> [--body <text>|--body-file <file>] [--base <branch>] [--draft]
  pr merge [number] --squash|--merge|--rebase [--delete-branch]
  pr edit <number> --replace <old text> --with <new text>     change a part of the body
  issue edit <number> --replace <old text> --with <new text>
  run [list]                    CI runs; --branch, --commit, --limit
  run view <id>                 jobs of one run, and the log of each failed job
  ci wait [PR|commit|branch]    wait for the end of CI: exit code 0 passed, 1 failed, 3 no end, 4 no CI
  ci wait --run <id>
  ci listen                     CI events of the projects of a manager
  api <path> [-X] [-f] [-F] [--input] [--paginate] [--full]
  accounts                      list the accounts; only the user can change them

Add \`-R <owner>/<repo>\` to use another repository.
`;

const COMMANDS: Readonly<Record<string, Command>> = { accounts, api, ci, issue, pr, run, status };

async function home(): Promise<Record<string, unknown>> {
  const help = ["Run `gh-axi pr`", "Run `gh-axi run`", "Run `gh-axi --help`"];
  return { bin: "gh-axi", description: DESCRIPTION, ...((await status([])) as object), help };
}

/** TOON, with one line for each command in `help`, so an agent can copy it. */
function render(output: object): string {
  const { help, ...fields } = output as { help?: readonly string[] };
  const lines = help?.length ? [`help[${help.length}]:`, ...help.map((line) => `  ${line}`)] : [];
  return [...(Object.keys(fields).length > 0 ? [encode(fields)] : []), ...lines].join("\n");
}

function print(output: unknown): void {
  process.stdout.write(`${typeof output === "string" ? output : render(output as object)}\n`);
}

export async function main(args: readonly string[]): Promise<void> {
  const [name, ...rest] = args;
  try {
    if (name === "--help" || name === "-h" || name === "help") return print(HELP.trimEnd());
    const command = name === undefined ? home : COMMANDS[name];
    if (!command) {
      process.exitCode = await runGh(args);
      return;
    }
    const result = await command(rest);
    print(result instanceof Result ? result.output : result);
    if (result instanceof Result) process.exitCode = result.exitCode;
  } catch (error) {
    if (error instanceof PassThrough) return passThrough(args);
    fail(error);
  }
}

async function passThrough(args: readonly string[]): Promise<void> {
  try {
    process.exitCode = await runGh(args);
  } catch (error) {
    fail(error);
  }
}

function fail(error: unknown): void {
  const output = errorOutput(error);
  print(output);
  process.exitCode = output.code === "VALIDATION_ERROR" ? 2 : 1;
}
