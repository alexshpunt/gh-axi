import { Accounts } from "../accounts/access.ts";
import { findRepository } from "../context.ts";
import { noAccountText } from "../errors.ts";
import type { Output } from "../output.ts";
import { readSettings } from "../settings.ts";
import { shimsAreActive } from "../shims/executable.ts";

/** Show the account that acts in this folder. It sends no request. */
export async function status(args: readonly string[]): Promise<Output> {
  const repository = findRepository(args);
  const selected = await new Accounts().store.select(repository);
  if (!selected) throw new Error(noAccountText(repository));
  const { account, source } = selected;
  const { rerunGate } = await readSettings();
  return {
    account: account.id,
    login: account.identity.login,
    kind: account.kind,
    selected: source === "default" ? "as the default account" : "for this repository",
    repository: repository ?? "none",
    commits: `${account.identity.name} <${account.identity.email}>`,
    git: shimsAreActive(rerunGate)
      ? "git and gh in this shell use this account"
      : "git and gh in this shell use your own login; only gh-axi uses this account",
  };
}
