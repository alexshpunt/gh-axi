import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { usage } from "./errors.ts";
import { PassThrough } from "./output.ts";

const REPOSITORY = { repo: { type: "string", short: "R" } } as const;

/** Read the arguments of a command that exists only in gh-axi. Unknown flags are an error. */
export function parseOwn<const T extends ParseArgsOptionsConfig>(
  args: readonly string[],
  options: T,
  help: readonly string[] = [],
) {
  try {
    return parseArgs({
      args: [...args],
      options: { ...REPOSITORY, ...options },
      allowPositionals: true,
    });
  } catch (error) {
    throw usage(
      error instanceof Error ? (error.message.split(". ")[0] ?? "") : "Wrong arguments.",
      help,
    );
  }
}

/** Read the arguments of a command that `gh` also has. With an unknown flag, `gh` runs it. */
export function parseShared<const T extends ParseArgsOptionsConfig>(
  args: readonly string[],
  options: T,
) {
  try {
    return parseOwn(args, options);
  } catch {
    throw new PassThrough();
  }
}

export function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0)
    throw usage(`${name} must be a positive number.`);
  return number;
}
