import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Pi extension: every shell that Pi starts gets `gh-axi`, and its `git` and `gh`.
 *
 * It changes only the environment of the Pi process, so the terminals of the user stay as they are.
 * The file is TypeScript because a reload of Pi does not read a changed JavaScript file again.
 */
export default function ghAxi(): void {
  const isWindows = process.platform === "win32";
  const shims = fileURLToPath(new URL(isWindows ? "../windows" : "../shims", import.meta.url));
  // Bash on Windows also takes a path with slashes, and a backslash has another meaning for it.
  const bashEnv = fileURLToPath(new URL("../shims/bash-env", import.meta.url)).replaceAll(
    path.sep,
    "/",
  );
  const folders = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((folder) => folder !== shims)
    // After a reload of Pi the folder of pi-clanker can stay on PATH, but its git and gh fail.
    .filter((folder) => !existsSync(path.join(folder, "git-credential-clanker")));
  process.env.PATH = [shims, ...folders].join(path.delimiter);
  // Without a level Bash treats the stdin of a child of Node.js as a remote login and ignores BASH_ENV.
  process.env.SHLVL ??= "1";
  if (process.env.BASH_ENV !== bashEnv) {
    if (process.env.BASH_ENV) process.env.GH_AXI_ORIGINAL_BASH_ENV = process.env.BASH_ENV;
    process.env.BASH_ENV = bashEnv;
  }
}
