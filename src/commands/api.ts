import { readFile } from "node:fs/promises";
import { text as streamText } from "node:stream/consumers";
import { parseShared } from "../arguments.ts";
import { commandContext, findRepository, selectedAccess } from "../context.ts";
import { usage } from "../errors.ts";
import type { GithubClient } from "../github/client.ts";
import { cutText, type Output, PassThrough, saveFull } from "../output.ts";

const OUTPUT_LIMIT = 20_000;
const MAX_PAGES = 100;

/** Set `a[b][]=value` in the way of `gh api`: brackets make objects and lists. */
function setField(target: Record<string, unknown>, field: string, convert: boolean): void {
  const separator = field.indexOf("=");
  if (separator < 1) throw usage(`The field "${field}" must be <key>=<value>.`);
  const key = field.slice(0, separator);
  const text = field.slice(separator + 1);
  // Nested keys and files are rare. `gh` has the complete rules for them.
  const isSpecial = convert && (text.startsWith("@") || /^\{(owner|repo|branch)\}$/u.test(text));
  if (/[[\]]/u.test(key) || isSpecial) throw new PassThrough();
  target[key] = convert ? fieldValue(text) : text;
}

function fieldValue(text: string): unknown {
  if (text === "true" || text === "false" || text === "null") return JSON.parse(text);
  if (/^-?\d+$/u.test(text)) return Number(text);
  return text;
}

async function fillPlaceholders(route: string, args: readonly string[]): Promise<string> {
  if (!/\{(owner|repo)\}/u.test(route)) return route;
  const { owner, name } = await commandContext(args);
  return route.replaceAll("{owner}", owner).replaceAll("{repo}", name);
}

function withQuery(route: string, fields: Record<string, unknown>): string {
  const query = new URLSearchParams(
    Object.entries(fields).map(([key, value]) => [key, String(value)]),
  ).toString();
  return query ? `${route}${route.includes("?") ? "&" : "?"}${query}` : route;
}

/** Read all pages of a list. Each page is a list, or an object that holds one list. */
async function readPages(client: GithubClient, route: string): Promise<unknown> {
  const items: unknown[] = [];
  let next: string | undefined = route;
  for (let page = 0; next; page++) {
    if (page === MAX_PAGES)
      throw usage(`The result has more than ${MAX_PAGES} pages. Use a filter.`);
    const { data, next: following }: { data: unknown; next?: string } = await client.rest(
      "GET",
      next,
    );
    if (!Array.isArray(data)) {
      // An object with one list can be joined only by its reader, so `gh` prints each page.
      if (page === 0 && !following) return data;
      throw new PassThrough();
    }
    items.push(...data);
    next = following;
  }
  return items;
}

async function print(content: string): Promise<Output> {
  const { text, full } = await cutText(content, OUTPUT_LIMIT);
  // The note goes to stderr, so a complete JSON output stays valid for a pipe.
  if (full)
    process.stderr.write(
      `gh-axi: the output is cut after ${OUTPUT_LIMIT} of ${content.length} characters. Full output: ${full}\nUse --jq to select fields, or --full.\n`,
    );
  return text;
}

/** One REST or GraphQL request. Flags that it does not know go to `gh api`. */
export async function api(args: readonly string[]): Promise<Output> {
  // The approval gate for CI reruns checks only the command line of `gh`.
  if (args.some((arg) => /rerun/iu.test(arg))) throw new PassThrough();
  const { values, positionals } = parseShared(args, {
    method: { type: "string", short: "X" },
    "raw-field": { type: "string", short: "f", multiple: true },
    field: { type: "string", short: "F", multiple: true },
    input: { type: "string" },
    paginate: { type: "boolean" },
    full: { type: "boolean" },
  });
  const [target] = positionals;
  if (!target || positionals.length > 1)
    throw usage("Give one API path.", [
      "Run `gh-axi api repos/{owner}/{repo}/pulls`",
      "Run `gh-axi api graphql -f query='{ viewer { login } }'`",
    ]);
  const isGraphql = /^\/?graphql$/u.test(target);
  // `gh` can send a GET request with a body.
  const isGetWithInput = values.method?.toUpperCase() === "GET" && values.input !== undefined;
  if ((isGraphql && values.paginate) || isGetWithInput || target.includes("{branch}"))
    throw new PassThrough();
  const fields: Record<string, unknown> = {};
  for (const field of values["raw-field"] ?? []) setField(fields, field, false);
  for (const field of values.field ?? []) setField(fields, field, true);
  const hasFields = Object.keys(fields).length > 0;
  const input = await readInput(values.input);
  const method = (
    values.method ?? (isGraphql || hasFields || input !== undefined ? "POST" : "GET")
  ).toUpperCase();

  if (isGraphql) {
    const { client } = await selectedAccess(findRepository(args));
    const { query, operationName, ...variables } = (input ?? fields) as Record<string, unknown>;
    if (typeof query !== "string")
      throw usage("Give the GraphQL query.", [
        "Run `gh-axi api graphql -f query='{ viewer { login } }'`",
      ]);
    const given = input === undefined ? variables : ((variables.variables ?? {}) as object);
    const operation = typeof operationName === "string" ? operationName : undefined;
    const data = await client.graphql(query, { ...given }, operation);
    return show(JSON.stringify({ data }), values.full);
  }

  let route = await fillPlaceholders(target.replace(/^(?!https:|\/)/u, "/"), args);
  const { client } = await selectedAccess(findRepository(["api", ...args]));
  if (method === "GET" || input !== undefined) route = withQuery(route, fields);
  if (values.paginate) {
    if (method !== "GET") throw usage("--paginate works only with GET.");
    return show(JSON.stringify(await readPages(client, route)), values.full);
  }
  const body = input ?? (hasFields && method !== "GET" ? fields : undefined);
  const response = await client.request(method, route, body);
  if (response.bytes.length === 0) return { status: response.status, result: "done" };
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(response.bytes);
  } catch {
    return {
      type: response.contentType,
      bytes: response.bytes.length,
      file: await saveFull(response.bytes, "bin"),
    };
  }
  return show(content, values.full);
}

async function show(content: string, full: boolean | undefined): Promise<Output> {
  return full ? content : print(content);
}

async function readInput(source: string | undefined): Promise<unknown> {
  if (source === undefined) return undefined;
  const content = source === "-" ? await streamText(process.stdin) : await readFile(source, "utf8");
  try {
    return JSON.parse(content) as unknown;
  } catch {
    throw usage("--input must be a JSON file.");
  }
}
