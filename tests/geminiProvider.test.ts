import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiProvider, thinkingConfigFor } from "../src/reading/providers/gemini.js";

const ok = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }] }), { status: 200 });
const bodyOf = (call: unknown[]) => JSON.parse((call[1] as { body: string }).body).generationConfig;

afterEach(() => vi.unstubAllGlobals());

describe("Gemini thinking setting", () => {
  it("picks the setting each model family understands", () => {
    expect(thinkingConfigFor("gemini-3.5-flash")).toEqual({ thinkingLevel: "low" });
    expect(thinkingConfigFor("gemini-3-flash")).toEqual({ thinkingLevel: "low" });
    expect(thinkingConfigFor("gemini-2.5-flash")).toEqual({ thinkingBudget: 0 });
    expect(thinkingConfigFor("gemini-2.5-flash-lite")).toEqual({ thinkingBudget: 0 });
    expect(thinkingConfigFor("gemini-2.0-flash")).toBeNull();
  });

  it("sends it with the request", async () => {
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal("fetch", fetchMock);
    await new GeminiProvider("k", "gemini-3.5-flash").call("hi", 1000);
    expect(bodyOf(fetchMock.mock.calls[0])).toMatchObject({ temperature: 0, thinkingConfig: { thinkingLevel: "low" } });
  });

  it("retries once without it when the model rejects it, and still returns the reading", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "thinking not supported" } }), { status: 400 }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", fetchMock);
    await expect(new GeminiProvider("k", "gemini-flash-latest").call("hi", 1000)).resolves.toEqual({ a: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodyOf(fetchMock.mock.calls[1]).thinkingConfig).toBeUndefined();
  });

  it("does not retry a real failure such as a bad key or quota", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(new GeminiProvider("k", "gemini-3.5-flash").call("hi", 1000)).rejects.toThrow(/429/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a model with no thinking setting is called once, with none", async () => {
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal("fetch", fetchMock);
    await new GeminiProvider("k", "gemini-2.0-flash").call("hi", 1000);
    expect(bodyOf(fetchMock.mock.calls[0]).thinkingConfig).toBeUndefined();
  });
});
