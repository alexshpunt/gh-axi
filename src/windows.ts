import type { Stats } from "node:fs";
import { rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export const isWindows = process.platform === "win32";

/**
 * Tells if only this user can read a file. Windows has no owner number and no mode for a file. There
 * the folder of the user profile, which has all files of gh-axi, is already closed to other users.
 */
export function isPrivate(info: Stats): boolean {
  return isWindows || (info.uid === process.getuid?.() && (info.mode & 0o077) === 0);
}

const BUSY_CODES = ["EPERM", "EACCES", "EBUSY"];
const BUSY_MS = 2000;
const RETRY_MS = 20;

/** Windows refuses an access to a file or folder that another process replaces or removes now. */
export function isBusy(error: unknown): boolean {
  return (
    isWindows &&
    error instanceof Error &&
    "code" in error &&
    BUSY_CODES.includes(String(error.code))
  );
}

/** Try an access to a file again while another process blocks it. */
export async function whenFree<T>(operation: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + BUSY_MS;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (!isBusy(error) || Date.now() >= deadline) throw error;
      await delay(RETRY_MS);
    }
  }
}

/** Put a complete file in the place of another one, which other processes can read at this time. */
export function replaceFile(from: string, to: string): Promise<void> {
  return whenFree(() => rename(from, to));
}

interface Program {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: { readonly windowsHide: true; readonly windowsVerbatimArguments?: true };
}

/** Each character that has a meaning for cmd.exe, also in quotes. */
const escapeForCmd = (text: string) => text.replaceAll(/[()[\]%!^"`<>&|;, *?]/gu, "^$&");

function quote(argument: string): string {
  // A backslash is special only before a quote.
  const text = argument.replaceAll(/(\\*)"/gu, '$1$1\\"').replace(/(\\*)$/u, "$1$1");
  // cmd.exe reads the text two times: here and when the batch file gives it to its program.
  return escapeForCmd(escapeForCmd(`"${text}"`));
}

/** How to start a program without a new window. Windows starts a batch file only through cmd.exe. */
export function programCall(command: string, args: readonly string[]): Program {
  if (!isWindows || !/\.(?:cmd|bat)$/iu.test(command))
    return { command, args, options: { windowsHide: true } };
  if (args.some((argument) => /[\r\n]/u.test(argument)))
    throw new Error(
      `${command} is a batch file, and Windows cannot give it a text with line breaks. Write the text to a file and give the file.`,
    );
  const line = [escapeForCmd(command), ...args.map(quote)].join(" ");
  return {
    command: process.env.ComSpec ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    options: { windowsHide: true, windowsVerbatimArguments: true },
  };
}
