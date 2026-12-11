import type { LlmProvider } from "./types.js";
import { RateLimitedError, retryAfterMsFrom } from "../quota.js";

/** Gemini free tier via AI Studio (PRD 13). Never logs the API key or the raw prompt text. */
export class GeminiProvider implements LlmProvider {
  readonly name = "gemini";

  constructor(private apiKey: string, private model: string) {}

  async call(prompt: string, timeoutMs: number): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0, responseMimeType: "application/json" },
          }),
          signal: controller.signal,
        },
      );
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
