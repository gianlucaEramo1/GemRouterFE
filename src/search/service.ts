import { randomUUID } from 'node:crypto';

import { nextUtcMonthStartMs, WebSearchLedger, type WebSearchEvent } from './ledger.js';
import { searchExa, searchTavily, WebSearchProviderError, type ProviderSearchResponse } from './providers.js';
import type {
  WebSearchAttempt,
  WebSearchConfig,
  WebSearchProviderConfig,
  WebSearchProviderId,
  WebSearchResult,
} from './types.js';

export type WebSearchFailureCode = 'web_search_not_configured' | 'web_search_quota_exhausted' | 'web_search_failed';

/** Raised when no configured provider could serve a search. */
export class WebSearchError extends Error {
  constructor(
    readonly code: WebSearchFailureCode,
    message: string,
    readonly statusCode: number,
    readonly attempts: WebSearchAttempt[],
  ) {
    super(message);
    this.name = 'WebSearchError';
  }
}

export interface WebSearchSuccess {
  provider: WebSearchProviderId;
  query: string;
  results: WebSearchResult[];
  cost: number;
  unit: 'credits' | 'usd';
  attempts: WebSearchAttempt[];
  latencyMs: number;
}

export interface WebSearchRequestContext {
  requestId?: string;
  appId?: string;
  appName?: string;
  signal?: AbortSignal;
}

type ProviderCall = (
  provider: WebSearchProviderConfig,
  query: string,
  options: { maxResults: number; maxSnippetChars: number; timeoutMs: number; signal?: AbortSignal },
) => Promise<ProviderSearchResponse>;

const PROVIDER_CALLS: Record<WebSearchProviderId, ProviderCall> = {
  exa: searchExa,
  tavily: searchTavily,
};

const PROVIDER_LABELS: Record<WebSearchProviderId, string> = {
  exa: 'Exa',
  tavily: 'Tavily',
};

const AUTH_COOLDOWN_MS = 60 * 60_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const TRANSIENT_COOLDOWN_MS = 30_000;
const QUERY_EXCERPT_CHARS = 160;

function excerpt(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length <= QUERY_EXCERPT_CHARS ? normalized : `${normalized.slice(0, QUERY_EXCERPT_CHARS - 1)}…`;
}

function cooldownFor(error: WebSearchProviderError): number {
  switch (error.code) {
    case 'auth_failed':
      return AUTH_COOLDOWN_MS;
    case 'rate_limited':
      return Math.max(RATE_LIMIT_COOLDOWN_MS, error.retryAfterMs ?? 0);
    case 'timeout':
    case 'upstream_error':
    case 'bad_response':
      return TRANSIENT_COOLDOWN_MS;
    default:
      return 0;
  }
}

export function createWebSearchService(config: WebSearchConfig, options: {
  now?: () => number;
  calls?: Partial<Record<WebSearchProviderId, ProviderCall>>;
} = {}) {
  const now = options.now ?? Date.now;
  const ledger = new WebSearchLedger(config.ledgerPath, now);
  const calls = { ...PROVIDER_CALLS, ...options.calls };

  function configuredProviders(): WebSearchProviderConfig[] {
    return config.providers.filter((provider) => provider.apiKey.length > 0);
  }

  /** Why a provider cannot take a request right now, or null when it can. */
  function unavailableReason(provider: WebSearchProviderConfig): string | null {
    const entry = ledger.provider(provider.id);
    if (entry.depletedUntil) return 'quota_exhausted';
    if (entry.used + provider.estimatedCost > provider.monthlyBudget + 1e-9) return 'local_budget_exhausted';
    if (entry.cooldownUntil) return `cooldown_${entry.cooldownReason ?? 'active'}`;
    return null;
  }

  function event(input: Omit<WebSearchEvent, 'id' | 'at'>): void {
    ledger.appendEvent({ id: `ws_${randomUUID().replace(/-/g, '').slice(0, 16)}`, at: new Date(now()).toISOString(), ...input });
  }

  async function search(query: string, context: WebSearchRequestContext = {}): Promise<WebSearchSuccess> {
    const started = now();
    const attempts: WebSearchAttempt[] = [];
    const providers = configuredProviders();
    const base = {
      requestId: context.requestId,
      appId: context.appId,
      appName: context.appName,
      queryExcerpt: excerpt(query),
    };
    if (providers.length === 0) {
      const error = new WebSearchError('web_search_not_configured',
        'Web search is not configured: set GEMROUTER_SEARCH_EXA_API_KEY and/or GEMROUTER_SEARCH_TAVILY_API_KEY.', 503, attempts);
      event({ ...base, provider: null, status: 'failed', code: error.code, message: error.message });
      throw error;
    }

    for (const provider of providers) {
      const reason = unavailableReason(provider);
      if (reason) {
        attempts.push({ provider: provider.id, status: 'skipped', code: reason });
        continue;
      }
      const attemptStarted = now();
      try {
        const response = await calls[provider.id](provider, query, {
          maxResults: config.maxResults,
          maxSnippetChars: config.maxSnippetChars,
          timeoutMs: config.timeoutMs,
          signal: context.signal,
        });
        const cost = response.cost ?? provider.estimatedCost;
        const latencyMs = now() - attemptStarted;
        ledger.recordSuccess(provider.id, cost);
        attempts.push({ provider: provider.id, status: 'succeeded', code: 'ok', latencyMs, cost, results: response.results.length });
        event({ ...base, provider: provider.id, status: 'succeeded', code: 'ok', latencyMs, results: response.results.length,
          cost, unit: provider.unit });
        return {
          provider: provider.id,
          query,
          results: response.results,
          cost,
          unit: provider.unit,
          attempts,
          latencyMs: now() - started,
        };
      } catch (error) {
        const failure = error instanceof WebSearchProviderError
          ? error
          : new WebSearchProviderError('upstream_error', error instanceof Error ? error.message : String(error));
        const latencyMs = now() - attemptStarted;
        ledger.recordFailure(provider.id, {
          code: failure.code,
          message: failure.message,
          cooldownMs: cooldownFor(failure),
          depleted: failure.code === 'quota_exhausted',
          // A timed-out request may still have been executed and billed upstream.
          cost: failure.code === 'timeout' ? provider.estimatedCost : undefined,
        });
        attempts.push({ provider: provider.id, status: 'failed', code: failure.code, statusCode: failure.statusCode,
          message: failure.message, latencyMs });
        event({ ...base, provider: provider.id, status: 'failed', code: failure.code, statusCode: failure.statusCode,
          message: failure.message, latencyMs, unit: provider.unit });
        if (context.signal?.aborted) break;
      }
    }

    const quotaOnly = attempts.length > 0 && attempts.every((attempt) => (
      attempt.code === 'quota_exhausted' || attempt.code === 'local_budget_exhausted'
    ));
    const summary = attempts.map((attempt) => `${attempt.provider}: ${attempt.code}`).join(', ');
    const error = quotaOnly
      ? new WebSearchError('web_search_quota_exhausted', `Web search quota exhausted for this month (${summary}).`, 429, attempts)
      : new WebSearchError('web_search_failed', `No web search provider could serve the request (${summary}).`, 503, attempts);
    event({ ...base, provider: null, status: 'failed', code: error.code, message: error.message, latencyMs: now() - started });
    throw error;
  }

  function snapshot(eventLimit = 50): Record<string, unknown> {
    const current = now();
    const providers = config.providers.map((provider) => {
      const configured = provider.apiKey.length > 0;
      const entry = ledger.provider(provider.id);
      const remaining = Math.max(0, provider.monthlyBudget - entry.used);
      const reason = configured ? unavailableReason(provider) : 'not_configured';
      const status = !configured
        ? 'not_configured'
        : reason === 'quota_exhausted'
          ? 'depleted'
          : reason === 'local_budget_exhausted'
            ? 'budget_exhausted'
            : reason
              ? 'cooldown'
              : 'ready';
      return {
        id: provider.id,
        label: PROVIDER_LABELS[provider.id],
        configured,
        status,
        mode: provider.mode,
        unit: provider.unit,
        budget: provider.monthlyBudget,
        used: entry.used,
        remaining: Number(remaining.toFixed(6)),
        percentUsed: provider.monthlyBudget > 0 ? Math.min(100, Math.round((entry.used / provider.monthlyBudget) * 100)) : 0,
        estimatedCost: provider.estimatedCost,
        estimatedSearchesLeft: provider.estimatedCost > 0 ? Math.floor(remaining / provider.estimatedCost) : null,
        monthRequests: entry.requests,
        monthFailures: entry.failures,
        todayRequests: entry.dayRequests,
        todayFailures: entry.dayFailures,
        cooldownUntil: entry.cooldownUntil ?? null,
        cooldownReason: entry.cooldownReason ?? null,
        depletedUntil: entry.depletedUntil ?? null,
        resetsAt: new Date(nextUtcMonthStartMs(current)).toISOString(),
        lastSuccessAt: entry.lastSuccessAt ?? null,
        lastFailureAt: entry.lastFailureAt ?? null,
        lastErrorCode: entry.lastErrorCode ?? null,
        lastError: entry.lastError ?? null,
      };
    });
    return {
      enabled: providers.some((provider) => provider.configured),
      onFailure: config.onFailure,
      maxResults: config.maxResults,
      providers,
      recent: ledger.events(eventLimit),
    };
  }

  return {
    search,
    snapshot,
    isConfigured: () => configuredProviders().length > 0,
    clearCooldown: (provider?: WebSearchProviderId) => ledger.clearCooldown(provider),
  };
}

export type WebSearchService = ReturnType<typeof createWebSearchService>;
