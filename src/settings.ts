import { readFile } from "node:fs/promises";
import path from "node:path";
import { configDirectory } from "./accounts/access.ts";

/** Optional settings that the user writes by hand to `config.json` in the settings folder. */
export interface Settings {
  /** A `gh` wrapper that must approve each CI rerun. It runs instead of `gh` for these commands. */
  readonly rerunGate?: string;
  /** A program that must approve each text before it goes to GitHub. */
  readonly textGate?: string;
}

export async function readSettings(directory = configDirectory()): Promise<Settings> {
  const file = path.join(directory, "config.json");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let value: unknown;
  try {
    // Some editors on Windows put a byte order mark before the text.
    value = JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
  const settings = value as Settings | null;
  // Without its gate a rerun or a text would pass without approval, so a wrong value is an error.
  for (const name of ["rerunGate", "textGate"] as const) {
    const gate: unknown = settings?.[name];
    if (gate !== undefined && (typeof gate !== "string" || !path.isAbsolute(gate)))
      throw new Error(`"${name}" in ${file} must be an absolute path.`);
  }
  return { rerunGate: settings?.rerunGate, textGate: settings?.textGate };
}
