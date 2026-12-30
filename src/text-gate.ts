import { spawn } from "node:child_process";
import { buffer, text as streamText } from "node:stream/consumers";
import { usage } from "./errors.ts";
import { readSettings } from "./settings.ts";
import { programCall } from "./windows.ts";

/** What the program learns: a command of `gh`, or a request that gh-axi makes itself. */
export type GateQuestion =
  | {
      readonly args: readonly string[];
      /** The repository that `gh` selects. */
      readonly repository?: string;
      /** The standard input, if the command reads it. */
      readonly input?: string;
    }
  | { readonly method: string; readonly url: string; readonly body?: unknown };

/**
 * Ask the program of the user if a text can go to GitHub. A program that is missing or fails also
 * stops the text, because GitHub keeps each version of a text.
 */
export async function askTextGate(
  program: string,
  question: GateQuestion,
  token: string,
): Promise<void> {
  const call = programCall(program, []);
  const child = spawn(call.command, call.args, {
    ...call.options,
    env: { ...process.env, GH_TOKEN: token },
    stdio: ["pipe", "ignore", "pipe"],
  });
  const ended = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  // A program can refuse before it has read the complete question.
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(question));
  const [code, reason] = await Promise.all([ended, streamText(child.stderr)]).catch(
    (error: unknown) => {
      throw new Error(
        `Nothing was sent, because the text gate ${program} does not start: ${String(error)}`,
      );
    },
  );
  if (code === 0) return;
  const [first, ...rest] = reason.trim().split("\n");
  throw usage(first || `Nothing was sent, because the text gate ${program} failed.`, rest);
}

/** The check of the requests that gh-axi makes itself. */
export async function approveRequest(
  request: { readonly method: string; readonly url: string; readonly body?: unknown },
  token: string,
): Promise<void> {
  const { textGate } = await readSettings();
  if (textGate) await askTextGate(textGate, request, token);
}

/** `-` or a device for the standard input, alone or in a flag such as `-F-` and `body=@-`. */
const READS_STDIN =
  /^(?:-\w*|--?[\w-]+=|.*=@)?(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/su;

/** Check a command of `gh`. Returns the standard input if the check had to read it. */
export async function approveCommand(
  args: readonly string[],
  repository: string | undefined,
  token: string,
): Promise<Buffer | undefined> {
  const { textGate } = await readSettings();
  if (!textGate) return undefined;
  const input =
    !process.stdin.isTTY && args.some((arg) => READS_STDIN.test(arg))
      ? await buffer(process.stdin)
      : undefined;
  await askTextGate(textGate, { args, repository, input: input?.toString() }, token);
  return input;
}
