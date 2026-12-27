const GITHUB_ORIGINS = new Set(["https://api.github.com", "https://github.com"]);

/**
 * `fetch` for GitHub. The integration tests replace GitHub with a server on this machine.
 *
 * Only a loopback address is accepted, so the variable cannot send a token to another machine.
 */
export function githubFetch(testOrigin = process.env.GH_AXI_TEST_GITHUB): typeof fetch {
  if (!testOrigin) return fetch;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/u.test(testOrigin))
    throw new Error("GH_AXI_TEST_GITHUB must be http://127.0.0.1:<port>.");
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!GITHUB_ORIGINS.has(url.origin)) return fetch(input, init);
    return fetch(`${testOrigin}${url.pathname}${url.search}`, init);
  };
}
