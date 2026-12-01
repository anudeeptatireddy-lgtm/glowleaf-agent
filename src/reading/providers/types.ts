export interface LlmProvider {
  name: string;
  /** Calls the provider with the given prompt and returns its parsed JSON output (unvalidated). Throws on any failure (network, timeout, non-2xx, unparseable JSON). */
  call(prompt: string, timeoutMs: number): Promise<unknown>;
}
