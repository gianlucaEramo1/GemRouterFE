export type WebSearchProviderId = 'exa' | 'tavily';

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  publishedDate?: string;
}

export interface WebSearchProviderConfig {
  id: WebSearchProviderId;
  apiKey: string;
  baseUrl: string;
  /** Exa `type` (auto, lite, ...) or Tavily `search_depth` (basic, advanced, ...). */
  mode: string;
  /** Free monthly allowance in the provider's own billing unit; resets on the 1st (UTC). */
  monthlyBudget: number;
  unit: 'credits' | 'usd';
  /** Conservative cost reserved before dispatch; replaced by the upstream figure when present. */
  estimatedCost: number;
}

export interface WebSearchConfig {
  /** Ordered provider chain. Providers without an API key are listed but never called. */
  providers: WebSearchProviderConfig[];
  maxResults: number;
  timeoutMs: number;
  maxSnippetChars: number;
  ledgerPath: string;
  /** What a search-enabled chat does when no provider can search: fail, or answer without results. */
  onFailure: 'error' | 'continue';
}

export type WebSearchAttemptStatus = 'succeeded' | 'failed' | 'skipped';

export interface WebSearchAttempt {
  provider: WebSearchProviderId;
  status: WebSearchAttemptStatus;
  /** Machine code: ok, auth_failed, quota_exhausted, rate_limited, timeout, upstream_error, ... */
  code: string;
  statusCode?: number | null;
  message?: string;
  latencyMs?: number;
  cost?: number;
  results?: number;
}

/** Compact search summary stored on interaction records and shown in the console. */
export interface WebSearchInteractionSummary {
  status: 'succeeded' | 'failed';
  provider?: WebSearchProviderId;
  results?: number;
  cost?: number;
  unit?: 'credits' | 'usd';
  code?: string;
  attempts?: Array<{ provider: WebSearchProviderId; status: WebSearchAttemptStatus; code: string }>;
}
