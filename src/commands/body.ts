import { readFile } from "node:fs/promises";
import { text as streamText } from "node:stream/consumers";
import { parseShared } from "../arguments.ts";
import { commandContext } from "../context.ts";
import { usage } from "../errors.ts";
import { type Output, PassThrough } from "../output.ts";
import { issueNumber } from "../repository.ts";

export async function readBody(file: string): Promise<string> {
  return file === "-" ? streamText(process.stdin) : readFile(file, "utf8");
}

/** Replace one part of the body of an issue or a PR. Every other edit goes to `gh`. */
export async function editBody(kind: "issue" | "pr", args: readonly string[]): Promise<Output> {
  if (!args.some((arg) => arg.startsWith("--replace"))) throw new PassThrough();
  const { values, positionals } = parseShared(args, {
    replace: { type: "string" },
    with: { type: "string" },
  });
  const number = issueNumber(positionals[0]);
  const { replace: old, with: next } = values;
  if (!number || !old || next === undefined)
    throw usage("Give the number, the old text and the new text.", [
      `Run \`gh-axi ${kind} edit 12 --replace '<old text>' --with '<new text>'\``,
    ]);
  const { client, repository } = await commandContext(args);
  // GitHub keeps the body of a PR in the issue with the same number.
  const route = `/repos/${repository}/issues/${number}`;
  const { data } = await client.rest<{ body: string | null }>("GET", route);
  // The web editor of GitHub saves CRLF line ends, which an agent cannot see.
  const body = (data.body ?? "").replaceAll("\r\n", "\n");
  const matches = body.split(old).length - 1;
  if (matches !== 1)
    throw usage(
      matches === 0
        ? `The body of #${number} does not contain this text.`
        : `The body of #${number} contains this text ${matches} times. Give a longer text.`,
      [`Run \`gh-axi ${kind} view ${number}\``],
    );
  await client.rest("PATCH", route, { body: body.replace(old, () => next) });
  return {
    edited: `#${number}`,
    url: `https://github.com/${repository}/${kind === "pr" ? "pull" : "issues"}/${number}`,
  };
}
