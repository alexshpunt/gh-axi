import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Each folder with shims has this file, so a shim never starts another copy of itself. */
const MARKER = ".gh-axi-shims";

export const shimDirectory = fileURLToPath(new URL("../../shims", import.meta.url));

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Find the real `git` or `gh` on PATH, behind the shims and the given wrapper. */
export function findExecutable(name: "git" | "gh", wrapper?: string): string {
  const skipped = wrapper && existsSync(wrapper) ? realpathSync(wrapper) : undefined;
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(directory) || existsSync(path.join(directory, MARKER))) continue;
    const candidate = path.join(directory, name);
    if (isExecutable(candidate) && realpathSync(candidate) !== skipped) return candidate;
  }
  throw new Error(`${name} is not installed, or it is not on PATH.`);
}

/** Tells if `git` and `gh` of this shell are the shims. */
export function shimsAreActive(): boolean {
  return (["git", "gh"] as const).every((name) => {
    const first = (process.env.PATH ?? "")
      .split(path.delimiter)
      .find((directory) => directory && isExecutable(path.join(directory, name)));
    return first !== undefined && existsSync(path.join(first, MARKER));
  });
}
