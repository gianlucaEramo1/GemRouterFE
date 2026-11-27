/**
 * In-memory limiter for failed dashboard logins, keyed by client address.
 *
 * After `maxFailures` wrong attempts inside `windowMs`, the address is refused
 * until that window, which starts at its first failure, has elapsed. A
 * successful login clears the address. State is per process and intentionally
 * lost on restart.
 */
export interface LoginThrottleOptions {
  maxFailures: number;
  windowMs: number;
  /** Upper bound on tracked addresses, so a flood of sources cannot grow memory. */
  maxTrackedKeys?: number;
  now?: () => number;
}

interface FailureWindow {
  count: number;
  firstAt: number;
}

export class LoginThrottle {
  private readonly failures = new Map<string, FailureWindow>();
  private readonly maxTrackedKeys: number;
  private readonly now: () => number;

  constructor(private readonly options: LoginThrottleOptions) {
    this.maxTrackedKeys = options.maxTrackedKeys ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  /** Milliseconds this address must wait before trying again; 0 when allowed. */
  retryAfterMs(key: string): number {
    const entry = this.current(key);
    if (!entry || entry.count < this.options.maxFailures) return 0;
    return Math.max(0, entry.firstAt + this.options.windowMs - this.now());
  }

  recordFailure(key: string): void {
    const entry = this.current(key);
    if (entry) {
      entry.count += 1;
      return;
    }
    if (this.failures.size >= this.maxTrackedKeys) this.prune();
    if (this.failures.size >= this.maxTrackedKeys) {
      // Still full of live windows: forget the oldest one (Map keeps insertion order).
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    this.failures.set(key, { count: 1, firstAt: this.now() });
  }

  recordSuccess(key: string): void {
    this.failures.delete(key);
  }

  private current(key: string): FailureWindow | undefined {
    const entry = this.failures.get(key);
    if (entry && this.now() - entry.firstAt >= this.options.windowMs) {
      this.failures.delete(key);
      return undefined;
    }
    return entry;
  }

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.failures) {
      if (now - entry.firstAt >= this.options.windowMs) this.failures.delete(key);
    }
  }
}
