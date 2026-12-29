import { homedir } from "node:os";
import path from "node:path";
import { githubFetch } from "../github/api-fetch.ts";
import { GithubClient, type GithubCredentials } from "../github/client.ts";
import { GithubRequestCoordinator } from "../github/request-coordinator.ts";
import { approveRequest } from "../text-gate.ts";
import { appToken } from "../worker/client.ts";
import { refreshUserToken } from "./oauth.ts";
import { AccountStore, type SelectedAccount } from "./store.ts";
import type { Account, AccountSecret } from "./types.ts";

const EXPIRY_MARGIN_MS = 120_000;

/** The settings folder. The tests select another folder; agents have no reason to do so. */
export function configDirectory(): string {
  const selected = process.env.GH_AXI_CONFIG_DIR;
  if (selected && !path.isAbsolute(selected))
    throw new Error("GH_AXI_CONFIG_DIR must be an absolute path.");
  return selected || path.join(homedir(), ".config", "gh-axi");
}

/** Everything that a command needs to work as one account. */
export interface AccountAccess extends SelectedAccount {
  readonly client: GithubClient;
  getToken(): Promise<string>;
}

function isExpired(secret: AccountSecret): boolean {
  return (
    secret.kind === "browser" &&
    secret.expiresAt !== undefined &&
    secret.expiresAt <= Date.now() + EXPIRY_MARGIN_MS
  );
}

export function quotaOwner(account: Account): string {
  return account.kind === "app"
    ? `installation:${account.appId}:${account.installationId}`
    : `user:${account.identity.login.toLowerCase()}`;
}

/** All processes share the known rate limits of an account. */
export function requestCoordinator(directory = configDirectory()): GithubRequestCoordinator {
  return new GithubRequestCoordinator(path.join(directory, "rate-limits"));
}

export class Accounts {
  readonly store: AccountStore;
  readonly coordinator: GithubRequestCoordinator;
  constructor(directory = configDirectory()) {
    this.store = new AccountStore(directory);
    this.coordinator = requestCoordinator(directory);
  }

  /** The access for a repository, or undefined if the user selected no account for it. */
  async access(repository?: string): Promise<AccountAccess | undefined> {
    const selected = await this.store.select(repository);
    if (!selected) return undefined;
    const getToken = () => this.#token(selected.account);
    const credentials: GithubCredentials = {
      quotaOwner: quotaOwner(selected.account),
      getToken: async () => ({ token: await getToken() }),
    };
    const client = new GithubClient(credentials, {
      fetcher: githubFetch(),
      coordinator: this.coordinator,
      approve: approveRequest,
    });
    return { ...selected, client, getToken };
  }

  async #token(account: Account): Promise<string> {
    if (account.kind === "app") return appToken(account);
    let secret = await this.store.secret(account.id);
    if (!secret) throw new Error("ACCOUNT_SECRET_MISSING");
    if (isExpired(secret))
      secret = await this.store.renewSecret(account.id, async (current) => {
        // Another process can renew the login while this one waits for the lock.
        if (account.kind !== "browser" || current.kind !== "browser" || !isExpired(current))
          return current;
        return refreshUserToken(account.clientId, current, {
          coordinator: this.coordinator,
          fetcher: githubFetch(),
          quotaOwner: quotaOwner(account),
        });
      });
    return secret.kind === "token" ? secret.token : secret.accessToken;
  }
}
