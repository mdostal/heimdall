// PANT-1567 — one chat call through an OpenRouter-compatible gateway, with
// the three numbers the bake-off compares besides quality: cost, latency,
// and whether it failed. Cost comes from the gateway's own usage.cost when
// it reports one (OpenRouter does), else from its /models price list.

export interface CompletionResult {
  ok: boolean;
  text: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  error?: string;
}

export interface CompletionRequest {
  model: string;
  system: string;
  user: string;
  /** Tokens for the visible answer. The reasoning budget is added on top. */
  maxTokens: number;
  /** Thinking budget for reasoning models (default 4000). Without it, reasoning eats max_tokens and the answer comes back empty. */
  reasoningTokens?: number;
}

export type CompleteFn = (request: CompletionRequest) => Promise<CompletionResult>;

export interface ModelPrice {
  inputPerToken: number;
  outputPerToken: number;
}

export const DEFAULT_GATEWAY_BASE_URL = "https://openrouter.ai/api/v1";

export async function fetchGatewayPrices(
  apiKey: string,
  baseUrl: string = DEFAULT_GATEWAY_BASE_URL,
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, ModelPrice>> {
  const prices = new Map<string, ModelPrice>();
  try {
    const response = await fetchImpl(`${baseUrl}/models`, { headers: { authorization: `Bearer ${apiKey}` } });
    if (!response.ok) return prices;
    const body = (await response.json()) as { data?: Array<{ id: string; pricing?: { prompt?: string; completion?: string } }> };
    for (const model of body.data ?? []) {
      const input = Number(model.pricing?.prompt);
      const output = Number(model.pricing?.completion);
      if (Number.isFinite(input) && Number.isFinite(output)) prices.set(model.id, { inputPerToken: input, outputPerToken: output });
    }
  } catch {
    // No price list: costs fall back to the gateway's usage.cost only.
  }
  return prices;
}

export function createGatewayClient(options: {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  prices?: Map<string, ModelPrice>;
  timeoutMs?: number;
  now?: () => number;
}): CompleteFn {
  const baseUrl = options.baseUrl ?? DEFAULT_GATEWAY_BASE_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? 180_000;

  const once: CompleteFn = async (request) => {
    const started = now();
    const failed = (error: string, costUsd = 0): CompletionResult => ({
      ok: false, text: "", inputTokens: 0, outputTokens: 0, costUsd, latencyMs: now() - started, error,
    });
    const reasoningTokens = request.reasoningTokens ?? 4000;
    try {
      const response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: request.model,
          max_tokens: request.maxTokens + reasoningTokens,
          reasoning: { max_tokens: reasoningTokens },
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.user },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = (await response.json().catch(() => ({}))) as {
        error?: { message?: string };
        choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
      };
      if (!response.ok || body.error) return failed(body.error?.message ?? `HTTP ${response.status}`);
      const text = body.choices?.[0]?.message?.content ?? "";
      const inputTokens = body.usage?.prompt_tokens ?? 0;
      const outputTokens = body.usage?.completion_tokens ?? 0;
      const price = options.prices?.get(request.model);
      const costUsd =
        typeof body.usage?.cost === "number"
          ? body.usage.cost
          : price
            ? inputTokens * price.inputPerToken + outputTokens * price.outputPerToken
            : 0;
      // A failed answer still cost money; count it so a model that burns tokens and fails isn't "cheap".
      if (!text.trim()) return failed(`empty completion (finish_reason ${body.choices?.[0]?.finish_reason ?? "unknown"})`, costUsd);
      return { ok: true, text, inputTokens, outputTokens, costUsd, latencyMs: now() - started };
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
  };

  // One retry for a transient gateway failure (no choices, 5xx, timeout); a
  // length cutoff or a provider refusal is the model's own result and stands.
  return async (request) => {
    const first = await once(request);
    if (first.ok || !isTransient(first.error)) return first;
    const second = await once(request);
    return { ...second, costUsd: second.costUsd + first.costUsd };
  };
}

export function isTransient(error: string | undefined): boolean {
  return !!error && /finish_reason unknown|HTTP 5\d\d|timeout|aborted|fetch failed/i.test(error);
}
