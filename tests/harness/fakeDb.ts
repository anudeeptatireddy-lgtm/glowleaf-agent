/**
 * A tiny in-memory stand-in for the single `tick_lock` query M0's tick()
 * issues, so scenario tests run with no network (definition of done,
 * section 15). Once M1+ land real queries, scenarios should run against a
 * disposable Neon branch instead and this fake retires.
 */
export class FakeTickLockDb {
  private lockedUntil: number | null = null;

  async query(text: string, params: unknown[] = []): Promise<any[]> {
    if (text.includes("tick_lock")) {
      const [nowIso, leaseIso] = params as [string, string];
      const now = new Date(nowIso).getTime();
      if (this.lockedUntil === null || this.lockedUntil < now) {
        this.lockedUntil = new Date(leaseIso).getTime();
        return [{ id: 1 }];
      }
      return [];
    }
    throw new Error(`FakeTickLockDb: unhandled query: ${text}`);
  }
}
