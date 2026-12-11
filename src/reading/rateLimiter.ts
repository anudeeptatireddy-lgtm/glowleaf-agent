// Per-provider rate limiter, daily counter and circuit breaker (PRD 8.4:
// "Each provider has a token-bucket rate limiter, a daily counter, and a
// circuit breaker.").

export interface RateLimiterConfig {
  requestsPerMinute: number;
  dailyCap: number;
  /** Consecutive failures before the circuit opens. */
  failureThreshold: number;
  /** How long the circuit stays open before allowing a trial call again. */
  cooldownMs: number;
}

export type LimiterVerdict = { allowed: true } | { allowed: false; reason: "rate_limited" | "daily_cap" | "circuit_open" };

export class ProviderLimiter {
  private tokens: number;
  private lastRefillAt: number;
  private dailyCount = 0;
  private dailyWindowStart: number;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;

  constructor(private cfg: RateLimiterConfig, now = Date.now()) {
    this.tokens = cfg.requestsPerMinute;
    this.lastRefillAt = now;
    this.dailyWindowStart = now;
  }

  private refill(now: number): void {
    const elapsedMin = (now - this.lastRefillAt) / 60_000;
    if (elapsedMin <= 0) return;
    this.tokens = Math.min(this.cfg.requestsPerMinute, this.tokens + elapsedMin * this.cfg.requestsPerMinute);
    this.lastRefillAt = now;

    if (now - this.dailyWindowStart >= 24 * 3_600_000) {
      this.dailyCount = 0;
      this.dailyWindowStart = now;
    }
  }

  check(now = Date.now()): LimiterVerdict {
    this.refill(now);
    if (now < this.circuitOpenUntil) return { allowed: false, reason: "circuit_open" };
    if (this.dailyCount >= this.cfg.dailyCap) return { allowed: false, reason: "daily_cap" };
    if (this.tokens < 1) return { allowed: false, reason: "rate_limited" };
    return { allowed: true };
  }

  /** Call only after `check()` returned allowed and you're about to make the request. */
  recordAttempt(now = Date.now()): void {
    this.refill(now);
    this.tokens = Math.max(0, this.tokens - 1);
    this.dailyCount++;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
  }

  /** The provider itself said "over the limit, wait this long": skip it for exactly that long (never shortens an open circuit). */
  tripFor(ms: number, now = Date.now()): void {
    this.circuitOpenUntil = Math.max(this.circuitOpenUntil, now + ms);
  }

  recordFailure(now = Date.now()): void {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.cfg.failureThreshold) {
      this.circuitOpenUntil = now + this.cfg.cooldownMs;
    }
  }
}
