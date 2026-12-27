import { readFile } from "node:fs/promises";
import path from "node:path";
import { configDirectory } from "./accounts/access.ts";

/** Optional settings that the user writes by hand to `config.json` in the settings folder. */
export interface Settings {
  /** A `gh` wrapper that must approve each CI rerun. It runs instead of `gh` for these commands. */
  readonly rerunGate?: string;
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
    value = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
  const gate = (value as Settings | null)?.rerunGate;
  if (gate === undefined) return {};
  // Without the gate a rerun would start without approval, so a wrong value is an error.
  if (typeof gate !== "string" || !path.isAbsolute(gate))
    throw new Error(`"rerunGate" in ${file} must be an absolute path.`);
  return { rerunGate: gate };
}
