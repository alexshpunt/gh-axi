import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { isBusy, isPrivate, replaceFile, whenFree } from "../windows.ts";
import type { Account, AccountSecret, GithubIdentity } from "./types.ts";

const ACCOUNTS_FILE = "accounts.json";
const CREDENTIALS_FILE = "credentials.json";
const MAX_FILE_BYTES = 1024 * 1024;
const LOCK_WAIT_MS = 30_000;

interface Accounts {
  readonly version: 1;
  accounts: Account[];
  default?: string;
  /** Account ID by lower-case `owner/repo`. */
  repositories: Record<string, string>;
}
interface Credentials {
  readonly version: 1;
  secrets: Record<string, AccountSecret>;
}
/** The account for a repository, and the setting that selected it. */
export interface SelectedAccount {
  readonly account: Account;
  readonly source: "repository" | "default";
}

/** The message is a fixed code. File and callback errors can carry secrets or private paths. */
export class AccountStoreError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "AccountStoreError";
    this.code = code;
  }
}
function fail(code: string): never {
  throw new AccountStoreError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error ? String(error.code) : undefined;
}
function isText(value: unknown, maximum: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    // oxlint-disable-next-line no-control-regex -- control characters must not reach Git or a terminal
    !/[\x00-\x1f\x7f-\x9f]/u.test(value)
  );
}
function isPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
export function isAccountId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(value);
}
/** `owner/repo` in lower case, or undefined if the text is not a repository name. */
export function repositoryKey(value: string): string | undefined {
  return /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/u.test(value)
    ? value.toLowerCase()
    : undefined;
}

function isIdentity(value: unknown): value is GithubIdentity {
  return (
    isRecord(value) &&
    isText(value.login, 100) &&
    isText(value.name, 256) &&
    isText(value.email, 320)
  );
}
function isAccount(value: unknown): value is Account {
  if (!isRecord(value) || !isAccountId(value.id) || !isIdentity(value.identity)) return false;
  switch (value.kind) {
    case "app":
      return (
        isPositive(value.appId) &&
        isPositive(value.installationId) &&
        isText(value.privateKeyPath, 4096) &&
        path.isAbsolute(value.privateKeyPath)
      );
    case "browser":
      return isText(value.clientId, 128);
    case "token":
      return true;
    default:
      return false;
  }
}
function isOptionalTime(value: unknown): boolean {
  return value === undefined || isPositive(value);
}
function isSecret(value: unknown): value is AccountSecret {
  if (!isRecord(value)) return false;
  if (value.kind === "token") return isText(value.token, 16_384);
  return (
    value.kind === "browser" &&
    isText(value.accessToken, 16_384) &&
    (value.refreshToken === undefined || isText(value.refreshToken, 16_384)) &&
    isOptionalTime(value.expiresAt) &&
    isOptionalTime(value.refreshExpiresAt)
  );
}
function parseAccounts(value: unknown): Accounts {
  if (value === undefined) return { version: 1, accounts: [], repositories: {} };
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !Array.isArray(value.accounts) ||
    !value.accounts.every(isAccount) ||
    !isRecord(value.repositories)
  )
    return fail("ACCOUNT_STORE_INVALID");
  const accounts: Account[] = value.accounts;
  const ids = new Set(accounts.map((account) => account.id));
  const repositories = Object.entries(value.repositories);
  if (
    ids.size !== accounts.length ||
    (value.default !== undefined && !ids.has(String(value.default))) ||
    repositories.some(([key, id]) => repositoryKey(key) !== key || !ids.has(String(id)))
  )
    return fail("ACCOUNT_STORE_INVALID");
  return {
    version: 1,
    accounts,
    ...(value.default === undefined ? {} : { default: String(value.default) }),
    repositories: Object.fromEntries(repositories.map(([key, id]) => [key, String(id)])),
  };
}
function parseCredentials(value: unknown): Credentials {
  if (value === undefined) return { version: 1, secrets: {} };
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.secrets))
    return fail("ACCOUNT_STORE_INVALID");
  const secrets: Record<string, AccountSecret> = {};
  for (const [id, secret] of Object.entries(value.secrets)) {
    if (!isAccountId(id) || !isSecret(secret)) return fail("ACCOUNT_STORE_INVALID");
    secrets[id] = secret;
  }
  return { version: 1, secrets };
}
function requireAccount(accounts: Accounts, id: string): Account {
  return accounts.accounts.find((account) => account.id === id) ?? fail("ACCOUNT_NOT_FOUND");
}

/**
 * Owner-only account settings and secrets.
 *
 * One lock covers all writes and the rotation of refresh tokens across processes. Reads take no
 * lock, because each write replaces a complete file.
 */
export class AccountStore {
  readonly directory: string;
  constructor(directory: string) {
    this.directory = path.resolve(directory);
  }

  async list(): Promise<Account[]> {
    return (await this.#accounts()).accounts;
  }
  /** The default account and the exceptions for single repositories. */
  async selection(): Promise<{ default?: string; repositories: Record<string, string> }> {
    const { default: id, repositories } = await this.#accounts();
    return { ...(id === undefined ? {} : { default: id }), repositories };
  }
  /** The account that the user selected. It never replaces a missing choice with another account. */
  async select(repository?: string): Promise<SelectedAccount | undefined> {
    const accounts = await this.#accounts();
    const own = repository && accounts.repositories[repository.toLowerCase()];
    const id = own ?? accounts.default;
    if (!id) return undefined;
    return { account: requireAccount(accounts, id), source: own ? "repository" : "default" };
  }

  /** Add an account, or renew the login of an account that has the same ID and kind. */
  async save(account: Account, secret?: AccountSecret): Promise<void> {
    if (!isAccount(account) || (secret !== undefined && !isSecret(secret)))
      fail("ACCOUNT_STORE_INVALID");
    if (secret?.kind !== (account.kind === "app" ? undefined : account.kind))
      fail("ACCOUNT_SECRET_REQUIRED");
    await this.#locked(async (guard) => {
      const accounts = await this.#accounts();
      const index = accounts.accounts.findIndex((entry) => entry.id === account.id);
      if (index >= 0 && accounts.accounts[index]?.kind !== account.kind) fail("ACCOUNT_ID_USED");
      const credentials = await this.#credentials();
      if (secret) credentials.secrets[account.id] = secret;
      else delete credentials.secrets[account.id];
      if (index >= 0) accounts.accounts[index] = account;
      else accounts.accounts.push(account);
      // A crash between the writes can leave a secret without an account, not the reverse.
      await this.#write(CREDENTIALS_FILE, credentials, guard);
      await this.#write(ACCOUNTS_FILE, accounts, guard);
    });
  }
  /** Remove an account with its secret and every setting that selects it. */
  async remove(id: string): Promise<void> {
    await this.#locked(async (guard) => {
      const accounts = await this.#accounts();
      requireAccount(accounts, id);
      accounts.accounts = accounts.accounts.filter((account) => account.id !== id);
      if (accounts.default === id) delete accounts.default;
      accounts.repositories = Object.fromEntries(
        Object.entries(accounts.repositories).filter(([, selected]) => selected !== id),
      );
      const credentials = await this.#credentials();
      delete credentials.secrets[id];
      await this.#write(ACCOUNTS_FILE, accounts, guard);
      await this.#write(CREDENTIALS_FILE, credentials, guard);
    });
  }
  async setDefault(id: string): Promise<void> {
    await this.#locked(async (guard) => {
      const accounts = await this.#accounts();
      requireAccount(accounts, id);
      accounts.default = id;
      await this.#write(ACCOUNTS_FILE, accounts, guard);
    });
  }
  /** Select the account of one repository. Without an ID the repository uses the default again. */
  async setRepository(repository: string, id: string | undefined): Promise<void> {
    const key = repositoryKey(repository) ?? fail("REPOSITORY_INVALID");
    await this.#locked(async (guard) => {
      const accounts = await this.#accounts();
      if (id === undefined) delete accounts.repositories[key];
      else accounts.repositories[key] = requireAccount(accounts, id).id;
      await this.#write(ACCOUNTS_FILE, accounts, guard);
    });
  }
  async secret(id: string): Promise<AccountSecret | undefined> {
    return (await this.#credentials()).secrets[id];
  }
  /** Replace a secret. The lock stays held during `renew`, so a refresh token is used only once. */
  async renewSecret(
    id: string,
    renew: (current: AccountSecret) => Promise<AccountSecret>,
  ): Promise<AccountSecret> {
    return this.#locked(async (guard) => {
      const account = requireAccount(await this.#accounts(), id);
      const credentials = await this.#credentials();
      const current = credentials.secrets[id] ?? fail("ACCOUNT_SECRET_MISSING");
      const next = await renew(current);
      if (next === current) return current;
      if (!isSecret(next) || next.kind !== account.kind) return fail("ACCOUNT_STORE_INVALID");
      credentials.secrets[id] = next;
      await this.#write(CREDENTIALS_FILE, credentials, guard);
      return next;
    });
  }

  async #accounts(): Promise<Accounts> {
    return parseAccounts(await this.#read(ACCOUNTS_FILE));
  }
  async #credentials(): Promise<Credentials> {
    return parseCredentials(await this.#read(CREDENTIALS_FILE));
  }

  async #prepareDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory);
    if (!info.isDirectory() || !isPrivate(info)) fail("ACCOUNT_STORE_UNSAFE");
  }
  async #read(name: string): Promise<unknown> {
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      file = await whenFree(() => open(path.join(this.directory, name), flags));
      const info = await file.stat();
      if (!info.isFile() || !isPrivate(info)) return fail("ACCOUNT_STORE_UNSAFE");
      if (info.size > MAX_FILE_BYTES) return fail("ACCOUNT_STORE_INVALID");
      return JSON.parse(await file.readFile("utf8")) as unknown;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      if (error instanceof AccountStoreError) throw error;
      return fail(
        errorCode(error) === "ELOOP"
          ? "ACCOUNT_STORE_UNSAFE"
          : error instanceof SyntaxError
            ? "ACCOUNT_STORE_INVALID"
            : "ACCOUNT_STORE_FAILED",
      );
    } finally {
      await file?.close();
    }
  }
  async #write(name: string, value: Accounts | Credentials, guard: () => void): Promise<void> {
    const temporary = path.join(this.directory, `.write-${randomUUID()}`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      guard();
      await replaceFile(temporary, path.join(this.directory, name));
    } finally {
      await unlink(temporary).catch((error: unknown) => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
    }
  }
  async #locked<T>(operation: (guard: () => void) => Promise<T>): Promise<T> {
    await this.#prepareDirectory();
    let compromised = false;
    const release = await this.#acquire(() => {
      compromised = true;
    });
    try {
      return await operation(() => {
        if (compromised) fail("ACCOUNT_STORE_LOCK_LOST");
      });
    } finally {
      await release().catch(() => {});
    }
  }
  async #acquire(onCompromised: () => void): Promise<() => Promise<void>> {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        return await lockfile.lock(this.directory, {
          realpath: false,
          lockfilePath: path.join(this.directory, ".store.lock"),
          retries: 0,
          stale: 30_000,
          update: 10_000,
          onCompromised,
        });
      } catch (error) {
        if (errorCode(error) !== "ELOCKED" && !isBusy(error)) throw error;
        if (Date.now() >= deadline) return fail("ACCOUNT_STORE_LOCKED");
        await delay(25);
      }
    }
  }
}
