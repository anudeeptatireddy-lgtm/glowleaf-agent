// Every timer decision (7.4) reads from a Clock, never from `new Date()`
// directly, so tests can run a two-hour scenario in milliseconds (14.1).

export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

/** Deterministic clock for scenarios: advances only when told to. */
export class SimClock implements Clock {
  private current: Date;

  constructor(start: Date = new Date("2026-12-01T00:00:00Z")) {
    this.current = start;
  }

  now(): Date {
    return this.current;
  }

  advanceMinutes(minutes: number): void {
    this.current = new Date(this.current.getTime() + minutes * 60_000);
  }

  set(date: Date): void {
    this.current = date;
  }
}
