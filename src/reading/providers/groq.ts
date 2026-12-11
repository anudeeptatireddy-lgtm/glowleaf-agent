import type { LlmProvider } from "./types.js";
import { noteQuota, RateLimitedError, retryAfterMsFrom } from "../quota.js";

/** Groq free tier, OpenAI-compatible (PRD 13). Never logs the API key or the raw prompt text. */
export class GroqProvider implements LlmProvider {
  readonly name = "groq";

  constructor(private apiKey: string, private model: string) {}

  async call(prompt: string, timeoutMs: number): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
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
        }),
        signal: controller.signal,
      });
      noteQuota("groq", res.headers); // the remaining free quota, from Groq's own headers (also sent with a 429)
      if (!res.ok) {
        // The provider's own short error text says why (bad key, wrong model, quota); neither our prompt nor the key appears in it.
        let why = "";
        try {
          why = String(((await res.json()) as any)?.error?.message ?? "").slice(0, 120);
        } catch {
          /* no JSON body */
        }
        const msg = `Groq request failed: ${res.status}${why ? ` (${why})` : ""}`;
        if (res.status === 429) throw new RateLimitedError(msg, retryAfterMsFrom(res.headers));
        throw new Error(msg);
      }
      const body = (await res.json()) as any;
      const text: string | undefined = body?.choices?.[0]?.message?.content;
      if (!text) throw new Error("Groq returned no text");
      return JSON.parse(text);
    } finally {
      clearTimeout(timeout);
    }
  }
}
