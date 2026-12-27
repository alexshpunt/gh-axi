import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { Accounts } from "../accounts/access.ts";
import { deviceLogin, verifyUser } from "../accounts/oauth.ts";
import { isAccountId, repositoryKey } from "../accounts/store.ts";
import type { Account, GithubIdentity } from "../accounts/types.ts";
import { parseOwn, positiveInteger } from "../arguments.ts";
import { usage } from "../errors.ts";
import { githubFetch } from "../github/api-fetch.ts";
import { GithubAppAuth, GithubAppRegistration } from "../github/auth.ts";
import type { GithubRequestCoordinator } from "../github/request-coordinator.ts";
import type { Output } from "../output.ts";
import { readSettings } from "../settings.ts";
import { shimsAreActive } from "../shims/executable.ts";

const ACCOUNTS_HELP = `usage: gh-axi accounts [command]
Only the user can change accounts, in a terminal.

commands:
  (none)                                   list the accounts
  add app <name> --app-id <id> --key <file> [--installation-id <id>]
  add browser <name> --client-id <id>      log in with a code in the browser
  add token <name>                         asks for the token
  default <name>                           use this account everywhere
  use <owner>/<repo> <name>                use this account for one repository
  use <owner>/<repo> --default             use the default account for it again
  remove <name>
`;

/**
 * Refuse a change from an agent.
 *
 * Some agents run commands in a terminal, so the shims also tell that the shell belongs to one.
 */
async function requireUser(): Promise<void> {
  const { rerunGate } = await readSettings();
  if (process.stdin.isTTY && process.stdout.isTTY && !shimsAreActive(rerunGate)) return;
  throw usage("Only the user can change GitHub accounts, in an own terminal.", [
    "Run `gh-axi status` to see the active account",
    "Ask the user to run this command",
  ]);
}

async function askSecret(prompt: string): Promise<string> {
  const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
  const terminal = createInterface({ input: process.stdin, output: muted, terminal: true });
  try {
    const answer = terminal.question("");
    // Now the terminal does not show what the user types.
    process.stderr.write(prompt);
    return (await answer).trim();
  } finally {
    terminal.close();
    process.stderr.write("\n");
  }
}

function requireId(id: string | undefined): string {
  if (isAccountId(id)) return id;
  throw usage("Give a name for the account: small letters, digits and hyphens.");
}

async function addApp(
  id: string,
  values: { "app-id"?: string; key?: string; "installation-id"?: string },
  options: { coordinator: GithubRequestCoordinator; fetcher: typeof fetch },
): Promise<Account> {
  const appId = Number(values["app-id"]);
  if (!values.key || !appId) throw usage("An App account needs --app-id and --key.");
  const privateKeyPath = path.resolve(values.key);
  let installationId = positiveInteger(values["installation-id"], 0, "--installation-id");
  if (!installationId) {
    const registration = new GithubAppRegistration({ appId, privateKeyPath }, options);
    const installations = await registration.listInstallations();
    const [only] = installations;
    if (!only || installations.length > 1)
      throw usage(
        only ? "The App has several installations. Select one." : "The App has no installation.",
        installations.map((entry) => `Add \`--installation-id ${entry.id}\` for ${entry.account}`),
      );
    installationId = only.id;
  }
  const auth = new GithubAppAuth({ appId, installationId, privateKeyPath }, options);
  try {
    await auth.initialize();
    const { login, name, email } = auth.identity;
    return {
      id,
      kind: "app",
      appId,
      installationId,
      privateKeyPath,
      identity: { login, name, email },
    };
  } finally {
    auth.clear();
  }
}

async function add(accounts: Accounts, args: readonly string[]): Promise<Output> {
  const { values, positionals } = parseOwn(args, {
    "app-id": { type: "string" },
    key: { type: "string" },
    "installation-id": { type: "string" },
    "client-id": { type: "string" },
  });
  const [kind, name] = positionals;
  const id = requireId(name);
  const options = { coordinator: accounts.coordinator, fetcher: githubFetch() };
  let identity: GithubIdentity;
  if (kind === "app") {
    const account = await addApp(id, values, options);
    await accounts.store.save(account);
    ({ identity } = account);
  } else if (kind === "browser") {
    const clientId = values["client-id"];
    if (!clientId) throw usage("A browser login needs --client-id of a GitHub App or OAuth App.");
    const secret = await deviceLogin(
      clientId,
      ({ verificationUri, userCode }) => {
        process.stderr.write(`Open ${verificationUri} and type the code ${userCode}\n`);
      },
      options,
    );
    identity = await verifyUser(secret.accessToken, options);
    await accounts.store.save({ id, kind, clientId, identity }, secret);
  } else if (kind === "token") {
    const token = await askSecret("GitHub token (it is not shown): ");
    identity = await verifyUser(token, options);
    await accounts.store.save({ id, kind, identity }, { kind, token });
  } else {
    throw usage("Select the kind of account: app, browser or token.", [
      "Run `gh-axi accounts --help`",
    ]);
  }
  // The first account is the only possible choice. Later accounts never change the selection.
  if ((await accounts.store.list()).length === 1) await accounts.store.setDefault(id);
  return { added: id, login: identity.login, ...(await list(accounts)) };
}

async function list(accounts: Accounts): Promise<Record<string, unknown>> {
  const all = await accounts.store.list();
  const { default: selected, repositories } = await accounts.store.selection();
  return {
    accounts: all.map((account) => ({
      name: account.id,
      login: account.identity.login,
      kind: account.kind,
      default: account.id === selected,
    })),
    ...(Object.keys(repositories).length > 0
      ? {
          repositories: Object.entries(repositories).map(([repository, name]) => ({
            repository,
            account: name,
          })),
        }
      : {}),
  };
}

export async function accounts(args: readonly string[]): Promise<Output> {
  const [command, ...rest] = args;
  if (rest.includes("--help") || command === "--help") return ACCOUNTS_HELP.trimEnd();
  const store = new Accounts();
  if (!command || command === "list") return list(store);
  if (!["add", "default", "use", "remove"].includes(command))
    throw usage(`Unknown command: accounts ${command}`, ["Run `gh-axi accounts --help`"]);
  await requireUser();
  switch (command) {
    case "add":
      return add(store, rest);
    case "default":
      await store.store.setDefault(requireId(rest[0]));
      break;
    case "remove":
      await store.store.remove(requireId(rest[0]));
      break;
    default: {
      const [repository, name] = rest;
      if (!repository || !repositoryKey(repository) || !name)
        throw usage("Give a repository and an account.", [
          "Run `gh-axi accounts use <owner>/<repo> <name>`",
        ]);
      await store.store.setRepository(
        repository,
        name === "--default" ? undefined : requireId(name),
      );
    }
  }
  return list(store);
}
