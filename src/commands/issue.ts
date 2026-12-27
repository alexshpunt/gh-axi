import { type Output, PassThrough } from "../output.ts";
import { editBody } from "./body.ts";

export async function issue(args: readonly string[]): Promise<Output> {
  if (args[0] === "edit") return editBody("issue", args.slice(1));
  throw new PassThrough();
}
