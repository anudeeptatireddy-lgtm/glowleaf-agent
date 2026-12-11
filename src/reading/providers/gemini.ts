import type { LlmProvider } from "./types.js";
import { RateLimitedError, retryAfterMsFrom } from "../quota.js";

/**
 * Reading a creator's reply is a small classification, not a reasoning task, so the model's "thinking" only adds
 * delay: the Flash models think by default and their latency swings from a few seconds to over the 20 s limit.
 * Turn it down where the model family supports it. Gemini 3 takes a level, 2.5 takes a token budget, 2.0 has none.
 */
export function thinkingConfigFor(model: string): Record<string, unknown> | null {
  if (/gemini-2\.0/.test(model)) return null;
  if (/gemini-2\.5/.test(model)) return { thinkingBudget: 0 };
  return { thinkingLevel: "low" };
}

/** Gemini free tier via AI Studio (PRD 13). Never logs the API key or the raw prompt text. */
export class GeminiProvider implements LlmProvider {
  readonly name = "gemini";

  constructor(private apiKey: string, private model: string) {}

  async call(prompt: string, timeoutMs: number): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
      const send = (thinking: Record<string, unknown> | null) =>
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0,
              responseMimeType: "application/json",
              ...(thinking ? { thinkingConfig: thinking } : {}),
            },
          }),
          signal: controller.signal,
        });
      const thinking = thinkingConfigFor(this.model);
      let res = await send(thinking);
      // A model that does not accept the thinking setting answers 400; the same request without it is always valid.
      if (res.status === 400 && thinking) res = await send(null);
      if (!res.ok) {
        // The provider's own short error text says why (bad key, wrong model, quota); neither our prompt nor the key appears in it.
        let why = "";
        try {
          why = String(((await res.json()) as any)?.error?.message ?? "").slice(0, 120);
        } catch {
          /* no JSON body */
        }
        const msg = `Gemini request failed: ${res.status}${why ? ` (${why})` : ""}`;
        if (res.status === 429) throw new RateLimitedError(msg, retryAfterMsFrom(res.headers));
        throw new Error(msg);
      }
      const body = (await res.json()) as any;
      const text: string | undefined = body?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) throw new Error("Gemini returned no text");
      return JSON.parse(text);
    } finally {
      clearTimeout(timeout);
    }
  }
}
