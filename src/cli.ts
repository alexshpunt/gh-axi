import { encode } from "@toon-format/toon";
import { accounts } from "./commands/accounts.ts";
import { api } from "./commands/api.ts";
import { ci } from "./commands/ci.ts";
import { issue } from "./commands/issue.ts";
import { pr } from "./commands/pr.ts";
import { run } from "./commands/run.ts";
import { status } from "./commands/status.ts";
import { errorOutput } from "./errors.ts";
import { type Command, type Output, PassThrough, Result } from "./output.ts";
import { argumentRepository } from "./repository.ts";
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
  run view <id>                 one run, and the log of each failed step
  run view --job <id>           one job and its log
  ci wait [PR|commit|branch]    wait for the end of CI: exit code 0 passed, 1 failed or cancelled, 3 no end, 4 no CI, 5 error
  ci wait --run <id>
  ci listen                     CI events of the projects of a manager
  api <path> [-X] [-f] [-F] [--input] [--paginate] [--full]
  accounts                      list the accounts; only the user can change them

Add \`-R <owner>/<repo>\` to use another repository.
`;

const COMMANDS: Readonly<Record<string, Command>> = { accounts, api, ci, issue, pr, run, status };

async function home(): Promise<Output> {
  const help = ["Run `gh-axi pr`", "Run `gh-axi run`", "Run `gh-axi --help`"];
  return { bin: "gh-axi", description: DESCRIPTION, ...((await status([])) as object), help };
}

/**
 * TOON, then texts, then the next commands. Texts are indented, so a text of another person cannot
 * look like a field or a command of gh-axi.
 */
function render({ texts = [], help = [], ...fields }: Exclude<Output, string>): string {
  const indent = (text: string) => text.replaceAll(/\r?\n/gu, "\n").replaceAll(/^(?=.)/gmu, "  ");
  return [
    ...(Object.keys(fields).length > 0 ? [encode(fields)] : []),
    ...texts.map(({ title, text }) => `${title}:\n${indent(text)}`),
    ...(help.length > 0 ? [`help[${help.length}]:`, ...help.map((line) => `  ${line}`)] : []),
  ].join("\n");
}

function print(output: Output): void {
  process.stdout.write(`${typeof output === "string" ? output : render(output)}\n`);
}

/** Add the repository of the command line to the next commands, so they work in each folder. */
function keepRepository(output: Output, args: readonly string[]): Output {
  if (typeof output === "string" || !output.help) return output;
  const repository = argumentRepository(args);
  if (!repository) return output;
  const help = output.help.map((line) =>
    line.replace(/`(gh-axi (?:pr|run|issue|ci wait)\b[^`]*)`/u, (match, command: string) =>
      command.includes(" -R ") ? match : `\`${command} -R ${repository}\``,
    ),
  );
  return { ...output, help };
}

export async function main(args: readonly string[]): Promise<void> {
  const [name, ...rest] = args;
  try {
    if (name === "--help" || name === "-h" || name === "help") return print(HELP.trimEnd());
    // `gh` has no help for these commands.
    if ((name === "ci" || name === "status") && rest.includes("--help"))
      return print(HELP.trimEnd());
    const command = name === undefined ? home : COMMANDS[name];
    if (!command) {
      process.exitCode = await runGh(args);
      return;
    }
    const result = await command(rest);
    print(keepRepository(result instanceof Result ? result.output : result, args));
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
  print({ ...output });
  process.exitCode = output.code === "VALIDATION_ERROR" ? 2 : 1;
}
