import { randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isWindows } from "./windows.ts";

/** A text with its own line breaks, such as a comment or a log. */
export interface TextBlock {
  readonly title: string;
  readonly text: string;
}

/**
 * What a command prints: plain text, or an object as TOON. The field `texts` is printed after the
 * other fields, and the field `help` at the end.
 */
export type Output =
  | string
  | (Record<string, unknown> & {
      readonly texts?: readonly TextBlock[];
      readonly help?: readonly string[];
    });

/** Thrown by an own command that cannot do what the arguments ask, so `gh` must do it. */
export class PassThrough extends Error {}

/** A result that is printed as usual, but ends the program with its own exit code. */
export class Result {
  readonly output: Output;
  readonly exitCode: number;
  constructor(output: Output, exitCode: number) {
    this.output = output;
    this.exitCode = exitCode;
  }
}

export type Command = (args: readonly string[]) => Promise<Output | Result>;

/** Save a complete output in a private temporary folder. */
export async function saveFull(content: string | Uint8Array, extension = "txt"): Promise<string> {
  const directory = path.join(
    tmpdir(),
    isWindows ? "gh-axi-output" : `gh-axi-output-${process.getuid?.()}`,
  );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (!isWindows && info.uid !== process.getuid?.()))
    throw new Error(`${directory} belongs to another user.`);
  const file = path.join(directory, `${randomUUID().slice(0, 8)}.${extension}`);
  await writeFile(file, content, { mode: 0o600 });
  // TOON doubles each backslash. Windows and its shells also read a path with slashes.
  return isWindows ? file.replaceAll("\\", "/") : file;
}

export interface CutText {
  readonly text: string;
  /** Path of the complete text, if it was cut. */
  readonly full?: string;
}

/** Keep the start of a long text and save the complete text in a file. */
export async function cutText(text: string, limit: number): Promise<CutText> {
  if (text.length <= limit) return { text };
  return { text: text.slice(0, limit), full: await saveFull(text) };
}

/** Age of a time in the largest fitting unit, such as `3h`. */
export function age(time: string | null | undefined, now = Date.now()): string {
  if (!time) return "";
  const minutes = Math.max(0, Math.floor((now - Date.parse(time)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
}
