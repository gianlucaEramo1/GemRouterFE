import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { WebSearchAttemptStatus, WebSearchProviderId } from './types.js';

/** Per-provider usage for the current UTC month (free allowances reset on the 1st). */
export interface WebSearchProviderLedger {
  month: string;
  used: number;
  requests: number;
  failures: number;
  day: string;
  dayRequests: number;
  dayFailures: number;
  cooldownUntil?: string;
  cooldownReason?: string;
  /** Set when the provider itself reported the allowance as exhausted. */
  depletedUntil?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  lastErrorCode?: string;
  lastError?: string;
}

export interface WebSearchEvent {
  id: string;
  at: string;
  requestId?: string;
  appId?: string;
  appName?: string;
  /** null for the request-level summary written when no provider could search. */
  provider: WebSearchProviderId | null;
  status: WebSearchAttemptStatus;
  code: string;
  statusCode?: number | null;
  message?: string;
  latencyMs?: number;
  results?: number;
  cost?: number;
  unit?: 'credits' | 'usd';
  queryExcerpt?: string;
}

interface LedgerFile {
  version: 1;
  providers: Partial<Record<WebSearchProviderId, WebSearchProviderLedger>>;
  events: WebSearchEvent[];
}

const MAX_EVENTS = 300;

export function utcMonthKey(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

export function utcDayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function nextUtcMonthStartMs(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

function emptyProvider(now: number): WebSearchProviderLedger {
  return {
    month: utcMonthKey(now),
    used: 0,
    requests: 0,
    failures: 0,
    day: utcDayKey(now),
    dayRequests: 0,
    dayFailures: 0,
  };
}

export class WebSearchLedger {
  private data: LedgerFile;

  constructor(private readonly filePath: string, private readonly now: () => number = Date.now) {
    this.data = this.load();
  }

  private load(): LedgerFile {
    if (!existsSync(this.filePath)) return { version: 1, providers: {}, events: [] };
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<LedgerFile>;
      return {
        version: 1,
        providers: parsed.providers && typeof parsed.providers === 'object' ? parsed.providers : {},
        events: Array.isArray(parsed.events) ? parsed.events.slice(0, MAX_EVENTS) : [],
      };
    } catch {
      return { version: 1, providers: {}, events: [] };
    }
  }

  private persist(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify(this.data, null, 2)}\n`);
  }

  /** Returns the provider entry rolled forward to the current month/day. */
  provider(id: WebSearchProviderId): WebSearchProviderLedger {
    const now = this.now();
    const month = utcMonthKey(now);
    const day = utcDayKey(now);
    let entry = this.data.providers[id] ?? emptyProvider(now);
    if (entry.month !== month) {
      // New allowance: usage, counters and any "depleted" park from last month reset.
      entry = { ...emptyProvider(now), lastSuccessAt: entry.lastSuccessAt, lastFailureAt: entry.lastFailureAt,
        lastErrorCode: entry.lastErrorCode, lastError: entry.lastError };
    }
    if (entry.day !== day) {
      entry.day = day;
      entry.dayRequests = 0;
      entry.dayFailures = 0;
    }
    if (entry.cooldownUntil && Date.parse(entry.cooldownUntil) <= now) {
      delete entry.cooldownUntil;
      delete entry.cooldownReason;
    }
    if (entry.depletedUntil && Date.parse(entry.depletedUntil) <= now) delete entry.depletedUntil;
    this.data.providers[id] = entry;
    return entry;
  }

  recordSuccess(id: WebSearchProviderId, cost: number): void {
    const entry = this.provider(id);
    entry.used = Number((entry.used + Math.max(0, cost)).toFixed(6));
    entry.requests += 1;
    entry.dayRequests += 1;
    entry.lastSuccessAt = new Date(this.now()).toISOString();
    this.persist();
  }

  recordFailure(id: WebSearchProviderId, input: {
    code: string;
    message?: string;
    cooldownMs?: number;
    depleted?: boolean;
    /** Charge failures that the provider may still bill (timeouts after dispatch). */
    cost?: number;
  }): void {
    const now = this.now();
    const entry = this.provider(id);
    entry.requests += 1;
    entry.failures += 1;
    entry.dayRequests += 1;
    entry.dayFailures += 1;
    if (input.cost) entry.used = Number((entry.used + input.cost).toFixed(6));
    entry.lastFailureAt = new Date(now).toISOString();
    entry.lastErrorCode = input.code;
    entry.lastError = input.message;
    if (input.depleted) entry.depletedUntil = new Date(nextUtcMonthStartMs(now)).toISOString();
    if (input.cooldownMs && input.cooldownMs > 0) {
      entry.cooldownUntil = new Date(now + input.cooldownMs).toISOString();
      entry.cooldownReason = input.code;
    }
    this.persist();
  }

  appendEvent(event: WebSearchEvent): void {
    this.data.events.unshift(event);
    if (this.data.events.length > MAX_EVENTS) this.data.events.length = MAX_EVENTS;
    this.persist();
  }

  events(limit = 50): WebSearchEvent[] {
    return this.data.events.slice(0, Math.max(0, limit));
  }

  clearCooldown(id?: WebSearchProviderId): void {
    for (const key of Object.keys(this.data.providers) as WebSearchProviderId[]) {
      if (id && key !== id) continue;
      const entry = this.provider(key);
      delete entry.cooldownUntil;
      delete entry.cooldownReason;
      delete entry.depletedUntil;
    }
    this.persist();
  }
}
