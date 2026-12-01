import type { LlmProvider } from "./types.js";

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
      if (!res.ok) throw new Error(`Groq request failed: ${res.status}`);
      const body = (await res.json()) as any;
      const text: string | undefined = body?.choices?.[0]?.message?.content;
      if (!text) throw new Error("Groq returned no text");
      return JSON.parse(text);
    } finally {
      clearTimeout(timeout);
    }
  }
}
