import { type AccountAccess, Accounts } from "./accounts/access.ts";
import { noAccountText, usage } from "./errors.ts";
import { argumentRepository, checkoutRepository } from "./repository.ts";
import { findExecutable } from "./shims/executable.ts";

/** The repository of a command and the account that the user selected for it. */
export interface CommandContext extends AccountAccess {
  /** `owner/repo` */
  readonly repository: string;
  readonly owner: string;
  readonly name: string;
}

/** The repository that the arguments name, else that of the current checkout. */
export function findRepository(args: readonly string[]): string | undefined {
  return argumentRepository(args) ?? checkoutRepository(findExecutable("git"));
}

export async function selectedAccess(repository: string | undefined): Promise<AccountAccess> {
  const access = await new Accounts().access(repository);
  if (!access) throw new Error(noAccountText(repository));
  return access;
}

export async function commandContext(args: readonly string[]): Promise<CommandContext> {
  const repository = findRepository(args);
  const [owner, name] = repository?.split("/") ?? [];
  if (!repository || !owner || !name)
    throw usage("This folder has no GitHub remote.", ["Add `-R <owner>/<repo>` to the command"]);
  return { ...(await selectedAccess(repository)), repository, owner, name };
}
