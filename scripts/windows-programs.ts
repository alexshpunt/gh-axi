// Builds the programs for Windows from windows/launcher.c. They are not in Git: CI builds them for a release.
// `CC` names another compiler, such as `CC="zig cc -target x86_64-windows-gnu"`.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const usual = process.platform === "win32" ? "gcc" : "x86_64-w64-mingw32-gcc";
const [compiler = usual, ...options] = (process.env.CC ?? usual).split(" ");

function build(name: string, script: string, ...extra: string[]): void {
  const target = `windows/${name}.exe`;
  // A C string between quotes, with two backslashes for one.
  const define = `-DSCRIPT=L"${script.replaceAll("/", "\\\\")}"`;
  const args = [
    define,
    ...options,
    "-O2",
    "-s",
    "-Wall",
    "-Werror",
    "-o",
    target,
    "windows/launcher.c",
  ];
  const { status, error } = spawnSync(compiler, [...args, ...extra], {
    cwd: root,
    stdio: "inherit",
  });
  if (error) throw error;
  if (status !== 0) process.exit(1);
}

build("git", "shims/git");
build("gh", "shims/gh");
build("gh-axi-broker", "dist/broker/main.js", "-DBROKER", "-mwindows", "-lshell32");
