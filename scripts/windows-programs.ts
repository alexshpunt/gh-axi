// Builds the programs for Windows from windows/launcher.c. They are not in Git: CI builds them for a release.
// `CC` names another compiler, such as `CC="zig cc -target x86_64-windows-gnu"`.
import { spawnSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const usual = process.platform === "win32" ? "gcc" : "x86_64-w64-mingw32-gcc";
const [compiler = usual, ...options] = (process.env.CC ?? usual).split(" ");

function build(target: string, ...extra: string[]): void {
  const args = [...options, "-O2", "-s", "-Wall", "-Werror", "-o", target, "windows/launcher.c"];
  const { status, error } = spawnSync(compiler, [...args, ...extra], {
    cwd: root,
    stdio: "inherit",
  });
  if (error) throw error;
  if (status !== 0) process.exit(1);
}

build("shims/git.exe");
copyFileSync(`${root}/shims/git.exe`, `${root}/shims/gh.exe`);
build("windows/gh-axi-broker.exe", "-DBROKER", "-mwindows", "-lshell32");
