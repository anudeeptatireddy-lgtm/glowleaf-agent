import type { LlmProvider } from "./types.js";
import { RateLimitedError, retryAfterMsFrom } from "../quota.js";

/**
 * Gemini via OpenRouter's gateway, for a deployment that only has an
 * OpenRouter key rather than a direct Google AI Studio key (GEMINI_BACKEND=
 * openrouter). OpenRouter is OpenAI-compatible, so this is the same request
 * shape as GroqProvider, just pointed at a different host and model
 * namespace. `model` must be an OpenRouter model id starting with "google/"
 * (e.g. "google/gemini-2.5-flash") — verify it against
 * https://openrouter.ai/api/v1/models before using it; model ids drift.
 * Never logs the API key or the raw prompt text.
 */
export class GeminiOpenRouterProvider implements LlmProvider {
  readonly name = "gemini-openrouter";

  constructor(private apiKey: string, private model: string) {}

  async call(prompt: string, timeoutMs: number): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: prompt }],
          // Pin execution to Google's own infrastructure rather than letting
          // OpenRouter route a "google/" model id through some other host.
          provider: { only: ["google-vertex", "google-ai-studio"], allow_fallbacks: false },
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        // The gateway's own error text ("No endpoints found for ...", "User not found") says why; our prompt and key never appear in it.
        let why = "";
        try {
          why = String(((await res.json()) as any)?.error?.message ?? "").slice(0, 120);
        } catch {
          /* no JSON body */
        }
        const msg = `OpenRouter request failed: ${res.status}${why ? ` (${why})` : ""}`;
        if (res.status === 429) throw new RateLimitedError(msg, retryAfterMsFrom(res.headers));
        throw new Error(msg);
      }
      const body = (await res.json()) as any;
      const text: string | undefined = body?.choices?.[0]?.message?.content;
      if (!text) throw new Error("OpenRouter returned no text");
      return JSON.parse(text);
    } finally {
      clearTimeout(timeout);
    }
  }
}
