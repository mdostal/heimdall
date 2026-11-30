import { test } from "node:test";
import assert from "node:assert/strict";
import { createGatewayClient } from "./gateway.js";

function fakeFetch(reply: unknown, seen: unknown[]): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    seen.push(JSON.parse(init.body as string));
    return new Response(JSON.stringify(reply), { status: 200 });
  }) as unknown as typeof fetch;
}

test("gateway adds a reasoning budget on top of the answer budget", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const complete = createGatewayClient({
    apiKey: "k",
    fetchImpl: fakeFetch({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, cost: 0.5 } }, seen),
  });
  const result = await complete({ model: "m", system: "s", user: "u", maxTokens: 100, reasoningTokens: 50 });
  assert.equal(result.ok, true);
  assert.equal(seen[0].max_tokens, 150);
  assert.deepEqual(seen[0].reasoning, { max_tokens: 50 });
});

test("an empty answer fails with its finish_reason and still counts its cost", async () => {
  const complete = createGatewayClient({
    apiKey: "k",
    fetchImpl: fakeFetch({ choices: [{ message: { content: "" }, finish_reason: "length" }], usage: { prompt_tokens: 1, completion_tokens: 300, cost: 0.02 } }, []),
  });
  const result = await complete({ model: "m", system: "s", user: "u", maxTokens: 100 });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /finish_reason length/);
  assert.equal(result.costUsd, 0.02);
});
