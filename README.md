# gh-axi

A GitHub CLI for coding agents, on top of `gh`. The user selects the GitHub account that agents work under. It works in each agent that can run a shell command, such as Pi, Claude Code and Codex.

- `gh-axi pr`, `run`, `ci` and `api` give short output with the next command. Run `gh-axi --help` for the list.
- All other commands go to `gh` with the same arguments and exit code, under the selected account.
- `git` and `gh` in the shells of an agent also use the selected account. The terminals of the user do not change.

gh-axi runs on Linux, WSL and Windows. It needs Node.js 24, `git` and `gh`, and on Linux also `flock`.

## Install

```bash
npm install --global https://github.com/alexshpunt/gh-axi/releases/latest/download/gh-axi.tgz
```

Run the same command to update. The package `gh-axi` in the npm registry is a different program.

The agents of Circus have this program as `hc github`, without an install.

## Accounts

Only the user can change accounts, in an own terminal. gh-axi refuses a change from an agent.

```bash
gh-axi accounts add app bot --app-id 123456 --key ~/keys/bot.pem   # a GitHub App
gh-axi accounts add browser me --client-id Iv1.example             # a login in the browser
gh-axi accounts add token me                                       # asks for a token
gh-axi accounts default bot
gh-axi accounts use octo/app me                                    # another account for one repository
gh-axi status                                                      # the account in this folder
```

- The first account becomes the default account.
- If a login fails, the command fails. gh-axi never uses another account in its place.
- The setting prevents mistakes. It is not a security boundary, because an agent runs as the same system user.

## Agent setup

Agents get `git` and `gh` from the folder `shims` of the package. In the examples, replace `/path/to/gh-axi` with the folder of the package: `npm root --global` prints the folder above it, `@alexshpunt/gh-axi`.

**Pi**: add this folder to `packages` in `~/.pi/agent/settings.json`.

**Claude Code**: add a hook to `SessionStart` in `~/.claude/settings.json`:

```json
{
  "hooks": [
    {
      "type": "command",
      "command": "echo '. \"/path/to/gh-axi/shims/bash-env\"' >> \"$CLAUDE_ENV_FILE\""
    }
  ]
}
```

**Codex**: add this to `~/.codex/config.toml`:

```toml
[shell_environment_policy]
set = { BASH_ENV = "/path/to/gh-axi/shims/bash-env" }
```

**Windows**: Pi needs no other setup. Claude Code and Codex also run commands in PowerShell, which does not read `bash-env`. So give them the `PATH` with the folder `windows` of the package in front. This prints it in quotes, ready for both files:

```powershell
ConvertTo-Json "$(npm root --global)\@alexshpunt\gh-axi\windows;$env:PATH"
```

- Claude Code: put it into `~/.claude/settings.json` as `"env": { "PATH": "C:\\..." }`. If you have Git Bash, also add the hook above, with slashes in the path: `C:/path/to/gh-axi/shims/bash-env`.
- Codex: `set = { PATH = "C:\\...", BASH_ENV = "C:/path/to/gh-axi/shims/bash-env" }`.

The two files keep a copy of your `PATH`. Do this again after you install a program that the agents need.

The programs `git.exe` and `gh.exe` in this folder are not signed, so Smart App Control of Windows blocks them.

To check an agent, let it run `gh-axi status`. The line `git` tells if `git` and `gh` use the account.

## Settings

The folder `~/.config/gh-axi` holds the accounts, the logins and the optional file `config.json`:

```json
{ "rerunGate": "/path/to/gate/gh", "textGate": "/path/to/text-gate" }
```

`rerunGate` is a program that gets each `gh` command about a CI rerun. It must refuse the command, or run the next `gh` on `PATH`.

`textGate` is a program that checks each text before it goes to GitHub, for example for private names in a public repository. GitHub keeps each version of a text, so a check in CI is too late. gh-axi starts the program before each command of `gh` and before each change that it makes itself, with one JSON object on the standard input:

- `{ "args", "repository", "input" }` for a command of `gh`: its arguments, the repository that `gh` selects, and the standard input if an argument such as `--body-file -` reads it.
- `{ "method", "url", "body" }` for a request of gh-axi.

`GH_TOKEN` has the token of the account. Exit code 0 lets the command pass. With any other code, gh-axi sends nothing and shows the standard error of the program. It also sends nothing if the program does not start.

## CI events

- `gh-axi ci wait` waits for the CI of a commit, branch, PR or run. Start it in the background. The exit code is 0 if CI passed, 1 if it failed or was cancelled (then the output has a `cancelled` line), 3 if it did not end in time (`--timeout <minutes>`, default 360), 4 if there is no CI and 5 if gh-axi could not read it. As in all commands, 2 is a wrong argument. Manual and scheduled runs of the commit count too.
- `gh-axi ci listen` prints the CI events of the projects in the nearest `.linear-project` file that has `"listen": "ci"`, and then ends. The broker service keeps an event until this command has printed it, so no event is lost between two calls.

### Broker service

One broker for each machine receives the GitHub events, reads the details from GitHub, and gives them to the listeners. It also starts the deploys of the dev parts, and local services can send a notice to a project through it. [docs/broker.md](docs/broker.md) gives its behavior and the protocol for its clients.

To install it, copy `systemd/pi-github-broker.service` to `~/.config/systemd/user` and add these lines to `[Service]`:

```ini
Environment=PI_GITHUB_BROKER_WORKSPACE=octo
Environment=GH_AXI_ROOT=/path/to/gh-axi
```

`PI_GITHUB_BROKER_WORKSPACE` is the Linear workspace and also the owner of the repositories. Then run `systemctl --user enable --now pi-github-broker.service`.

On Windows, the program `windows\gh-axi-broker.exe` runs the broker without a window and starts it again after a failure. The argument is the workspace. These lines start it now and at each logon, without administrator rights:

```powershell
$broker = "$(npm root --global)\@alexshpunt\gh-axi\windows\gh-axi-broker.exe"
Set-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Run gh-axi-broker "`"$broker`" octo"
Start-Process $broker octo
```

To stop it, run `Stop-Process -Name gh-axi-broker`. Do this before each update of gh-axi, because Windows cannot replace a running program. To remove it, also run `Remove-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Run gh-axi-broker`.

- The broker works under the default account, which must be a GitHub App that is installed on all these repositories. After you change the default account, restart the service.
- It reads the address and the token of the event receiver from `~/.config/agent-infrastructure/worker.json`.
- The socket `broker.sock` and the state are in `~/.local/state/pi-agent-github`. The state holds the events that wait for a listener. A restart loses nothing. On Windows, `broker.sock` is a file with the name of a pipe and a secret, and `broker.log` beside it has the output.
- After an update of gh-axi, run `npm run build` and restart the service.

## Development

```bash
npm run check   # format, lint, types and tests
```

The programs for Windows are built from `windows/launcher.c` with `npm run build:windows`, which needs `gcc` of MinGW. CI does it for a release.

A tag `v<version>` that matches `package.json` makes a GitHub release: `gh-axi.tgz`, and `hc-github.tgz` for Circus with the names of its commands ([scripts/hc-names.ts](scripts/hc-names.ts)).

The tests run the real program against a GitHub server on this machine. The files in `test/approved` hold the output that the user approved. To write them again, run the tests with `GH_AXI_WRITE_APPROVED=1`, and show the difference to the user before you commit it.
