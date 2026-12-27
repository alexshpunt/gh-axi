import { AccountStoreError } from "./accounts/store.ts";
import { GithubApiError } from "./github/client.ts";

/** Clear text for the fixed codes of the account, login and request layers. */
const MESSAGES: Readonly<Record<string, string>> = {
  ACCOUNT_ID_USED: "Another kind of account uses this name. Remove it first, or use a new name.",
  ACCOUNT_NOT_FOUND: "No account has this name.",
  ACCOUNT_SECRET_MISSING:
    "The login of this account is missing. The user must add the account again.",
  ACCOUNT_STORE_INVALID: "The account settings are damaged. Repair or remove ~/.config/gh-axi.",
  ACCOUNT_STORE_LOCKED: "Another process uses the account settings. Try again.",
  ACCOUNT_STORE_UNSAFE:
    "Other users can read the account settings. Run `chmod -R go= ~/.config/gh-axi`.",
  GH_AUTH_ACCESS_DENIED: "The login was refused in the browser.",
  GH_AUTH_DEVICE_DISABLED: "The device login is not enabled for this GitHub App.",
  GH_AUTH_DEVICE_EXPIRED: "The login code expired. Start the login again.",
  GH_AUTH_FAILED: "The login of the selected account failed. No other account was used.",
  GH_AUTH_REFRESH_EXPIRED:
    "The login of this account expired. The user must add the account again.",
  GH_AUTH_REFRESH_REJECTED:
    "GitHub refused to renew the login. The user must add the account again.",
  GH_AUTH_REFRESH_REQUIRED:
    "The login of this account expired. The user must add the account again.",
  GH_AUTH_UNAUTHORIZED: "GitHub refused this login.",
  GH_CREDENTIAL_IN_RESPONSE: "The response contained the token, so gh-axi did not show it.",
  GH_FORBIDDEN: "The selected account has no permission for this.",
  GH_GRAPHQL_ERROR: "GitHub refused the GraphQL query.",
  GH_HTTP_ERROR: "GitHub refused the request.",
  GH_NOT_FOUND: "GitHub did not find this, or the selected account cannot see it.",
  GH_RATE_LIMITED: "The GitHub rate limit of this account is used up. Do not repeat the command.",
  GH_RATE_QUEUE_FULL: "Too many requests to GitHub wait on this machine. Try again later.",
  GH_REQUEST_FAILED: "GitHub did not answer. Check the network.",
  GH_RESPONSE_TOO_LARGE: "The response is too large.",
  GH_SERVER_ERROR: "GitHub has a server error. Try again later.",
  GH_TIMEOUT: "GitHub did not answer in time.",
  GH_UNAUTHORIZED: "GitHub refused the login of the selected account. No other account was used.",
};

/** A failure that the agent can correct, with commands that work. */
export class UsageError extends Error {
  readonly help: readonly string[];
  constructor(message: string, help: readonly string[]) {
    super(message);
    this.name = "UsageError";
    this.help = help;
  }
}
export function usage(message: string, help: readonly string[] = []): UsageError {
  return new UsageError(message, help);
}

export function noAccountText(repository?: string): string {
  return `No GitHub account is selected${repository ? ` for ${repository}` : ""}. The user must run \`gh-axi accounts add\` in a terminal.`;
}

export interface ErrorOutput {
  readonly error: string;
  readonly code: string;
  readonly help?: readonly string[];
}

function resetTime(error: GithubApiError): string {
  const reset = error.metadata?.rateLimit.resetAt;
  return reset ? ` It resets at ${new Date(reset).toISOString()}.` : "";
}

/** Turn any failure into output for an agent. */
export function errorOutput(error: unknown): ErrorOutput {
  if (error instanceof UsageError)
    return {
      error: error.message,
      code: "VALIDATION_ERROR",
      ...(error.help.length > 0 ? { help: error.help } : {}),
    };
  if (!(error instanceof Error)) return { error: String(error), code: "UNKNOWN" };
  const known = MESSAGES[error.message];
  if (error instanceof GithubApiError) {
    const text = `${known ?? "The GitHub request failed."}${resetTime(error)}`;
    return {
      error: error.detail ? `${text} GitHub says: ${error.detail}` : text,
      code: error.code,
      ...(error.effect === "unknown"
        ? { help: ["The change can be applied. Check the result before you repeat the command."] }
        : {}),
    };
  }
  const code = error instanceof AccountStoreError || known ? error.message : "UNKNOWN";
  return { error: known ?? error.message, code };
}

export function errorText(error: unknown): string {
  return errorOutput(error).error;
}
