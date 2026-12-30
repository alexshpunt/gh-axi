import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isWindows } from "../windows.ts";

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

/** Windows tells by the end of the name that a file is a program. */
const EXTENSIONS = isWindows ? [".com", ".exe", ".bat", ".cmd"] : [""];

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The files on PATH that are the program, without the given wrapper, in the order of PATH. */
function* programsOnPath(name: "git" | "gh", wrapper?: string): Generator<string> {
  const skipped = wrapper && existsSync(wrapper) ? realpathSync(wrapper) : undefined;
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of EXTENSIONS) {
      const candidate = path.join(directory, name + extension);
      if (isExecutable(candidate) && realpathSync(candidate) !== skipped) yield candidate;
    }
  }
}

const isShim = (file: string) => existsSync(path.join(path.dirname(file), MARKER));

/** Find the real `git` or `gh` on PATH, behind the shims and the given wrapper. */
export function findExecutable(name: "git" | "gh", wrapper?: string): string {
  for (const file of programsOnPath(name, wrapper))
    if (path.isAbsolute(file) && !isShim(file)) return file;
  throw new Error(`${name} is not installed, or it is not on PATH.`);
}

/** Tells if `git` and `gh` of this shell are the shims. The rerun gate can be before them. */
export function shimsAreActive(rerunGate?: string): boolean {
  return (["git", "gh"] as const).every((name) => {
    const [first] = programsOnPath(name, rerunGate);
    return first !== undefined && isShim(first);
  });
}
