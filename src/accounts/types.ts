import type { GithubRequestCoordinator } from "../github/request-coordinator.ts";

/** The GitHub user or bot that GitHub itself confirmed for an account. */
export interface GithubIdentity {
  readonly login: string;
  readonly name: string;
  readonly email: string;
}

interface AccountBase {
  /** Local name that the user gives to the account, such as `work` or `bot`. */
  readonly id: string;
  readonly identity: GithubIdentity;
}
export interface AppAccount extends AccountBase {
  readonly kind: "app";
  readonly appId: number;
  readonly installationId: number;
  readonly privateKeyPath: string;
}
export interface BrowserAccount extends AccountBase {
  readonly kind: "browser";
  readonly clientId: string;
}
export interface TokenAccount extends AccountBase {
  readonly kind: "token";
}
/** Non-secret account settings. Secrets are only in the credential file. */
export type Account = AppAccount | BrowserAccount | TokenAccount;

export interface TokenSecret {
  readonly kind: "token";
  readonly token: string;
}
export interface BrowserSecret {
  readonly kind: "browser";
  readonly accessToken: string;
  readonly expiresAt?: number;
  readonly refreshToken?: string;
  readonly refreshExpiresAt?: number;
}
export type AccountSecret = TokenSecret | BrowserSecret;

export interface DeviceCode {
  readonly verificationUri: string;
  readonly userCode: string;
  readonly expiresAt: number;
}
export interface AuthOptions {
  readonly coordinator?: GithubRequestCoordinator;
  /** Upstream quota owner hint, never proof of account identity. */
  readonly quotaOwner?: string;
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}
