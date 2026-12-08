// PANT-2108: Heimdall's write endpoints need the Pantheon operator token.
// Suites that exercise route behaviour (not auth) call useTestOperatorToken()
// once: it sets PANTHEON_OPERATOR_TOKEN for every server built from
// process.env afterwards, and adds the token header to local write requests
// that do not carry one, so each existing write test also proves a valid
// token is accepted. The auth contract itself (no token -> 401, wrong token
// -> 401, unconfigured -> 503) is tested in src/api/operator-token.test.ts.

export const TEST_OPERATOR_TOKEN = "test-operator-token";

let installed = false;

export function useTestOperatorToken(): void {
  process.env.PANTHEON_OPERATOR_TOKEN = TEST_OPERATOR_TOKEN;
  if (installed) return;
  installed = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(url);
    if (!local || ["GET", "HEAD", "OPTIONS"].includes(method)) return realFetch(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has("x-pantheon-operator-token") && !headers.has("authorization")) {
      headers.set("x-pantheon-operator-token", TEST_OPERATOR_TOKEN);
    }
    return realFetch(input, { ...init, headers });
  };
}
