import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Each folder with shims has this file, so a shim never starts another copy of itself. */
const MARKER = ".gh-axi-shims";

/** How many shims are above this process. */
const DEPTH = "GH_AXI_DEPTH";
/** A hook of Git can start `git` again, but it does not do this so many times. */
const MAX_DEPTH = 10;

export const shimDirectory = fileURLToPath(new URL("../../shims", import.meta.url));

/** Stop a loop with another wrapper on PATH that starts the shim again. */
export function enterShim(name: string): void {
  const depth = Number(process.env[DEPTH] ?? 0) + 1;
  if (depth > MAX_DEPTH)
    throw new Error(
      `${name} started itself again and again. Another program on PATH also wraps git or gh, and it starts gh-axi. Remove its folder from PATH.`,
    );
  process.env[DEPTH] = String(depth);
}

/** The environment for a question to `git`. It never starts a shim, so the first one is a loop. */
export function questionEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, [DEPTH]: String(MAX_DEPTH) };
}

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
