import type { WebSearchProviderConfig, WebSearchResult } from './types.js';

export type WebSearchProviderErrorCode =
  | 'auth_failed'
  | 'quota_exhausted'
  | 'rate_limited'
  | 'timeout'
  | 'invalid_request'
  | 'upstream_error'
  | 'bad_response';

export class WebSearchProviderError extends Error {
  constructor(
    readonly code: WebSearchProviderErrorCode,
    message: string,
    readonly statusCode: number | null = null,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'WebSearchProviderError';
  }
}

export interface ProviderSearchResponse {
  results: WebSearchResult[];
  /** Upstream-reported cost in the provider's unit, when the response carries it. */
  cost: number | null;
}

const MAX_ERROR_MESSAGE = 200;

function clip(value: string, max: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

function retryAfterMs(response: Response): number | undefined {
  const value = response.headers.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

function errorText(payload: unknown, fallback: string): string {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    const detail = record.detail;
    const candidates = [
      record.error,
      record.message,
      typeof detail === 'object' && detail ? (detail as Record<string, unknown>).error : detail,
    ];
    const text = candidates.find((value) => typeof value === 'string' && value.trim());
    if (typeof text === 'string') return clip(text, MAX_ERROR_MESSAGE);
  }
  return fallback;
}

const QUOTA_TEXT = /credit|quota|usage limit|plan limit|exceed|insufficient|balance|payment/i;

/** Shared HTTP status → error mapping. Provider-specific quota statuses are passed in. */
function classifyHttpFailure(input: {
  provider: string;
  response: Response;
  payload: unknown;
  quotaStatuses: number[];
}): WebSearchProviderError {
  const { response, payload } = input;
  const status = response.status;
  const message = errorText(payload, `${input.provider} search failed with HTTP ${status}`);
  if (input.quotaStatuses.includes(status)) {
    return new WebSearchProviderError('quota_exhausted', message, status);
  }
  if (status === 401 || status === 403) {
    // Some providers answer an exhausted free plan with 403 + a credits message.
    return QUOTA_TEXT.test(message)
      ? new WebSearchProviderError('quota_exhausted', message, status)
      : new WebSearchProviderError('auth_failed', message, status);
  }
  if (status === 429) {
    return QUOTA_TEXT.test(message) && !/per (?:second|minute)|rate/i.test(message)
      ? new WebSearchProviderError('quota_exhausted', message, status)
      : new WebSearchProviderError('rate_limited', message, status, retryAfterMs(response));
  }
  if (status === 400 || status === 422) return new WebSearchProviderError('invalid_request', message, status);
  return new WebSearchProviderError('upstream_error', message, status);
}

async function postJson(input: {
  provider: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
  quotaStatuses: number[];
}): Promise<unknown> {
  const timeout = AbortSignal.timeout(input.timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(input.url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', ...input.headers },
      body: JSON.stringify(input.body),
      signal,
    });
  } catch (error) {
    const aborted = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError' || /abort|timeout/i.test(error.message));
    throw new WebSearchProviderError(
      aborted ? 'timeout' : 'upstream_error',
      aborted ? `${input.provider} search timed out after ${input.timeoutMs} ms` : clip(error instanceof Error ? error.message : String(error), MAX_ERROR_MESSAGE),
    );
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw classifyHttpFailure({ provider: input.provider, response, payload, quotaStatuses: input.quotaStatuses });
  }
  if (!payload || typeof payload !== 'object') {
    throw new WebSearchProviderError('bad_response', `${input.provider} returned a non-JSON response`, response.status);
  }
  return payload;
}

function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export async function searchExa(
  provider: WebSearchProviderConfig,
  query: string,
  options: { maxResults: number; maxSnippetChars: number; timeoutMs: number; signal?: AbortSignal },
): Promise<ProviderSearchResponse> {
  const payload = await postJson({
    provider: 'exa',
    url: `${provider.baseUrl.replace(/\/+$/, '')}/search`,
    headers: { 'x-api-key': provider.apiKey },
    body: {
      query,
      type: provider.mode,
      numResults: options.maxResults,
      contents: { highlights: true },
    },
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    // 402 Payment Required is how a prepaid balance running out is reported.
    quotaStatuses: [402],
  }) as Record<string, unknown>;
  const rawResults = Array.isArray(payload.results) ? payload.results : [];
  const results = rawResults.flatMap((entry): WebSearchResult[] => {
    if (!entry || typeof entry !== 'object') return [];
    const record = entry as Record<string, unknown>;
    const url = safeHttpUrl(record.url);
    if (!url) return [];
    const highlights = Array.isArray(record.highlights)
      ? record.highlights.filter((value): value is string => typeof value === 'string')
      : [];
    const snippet = highlights.join(' … ') || asString(record.summary) || asString(record.text);
    return [{
      title: clip(asString(record.title) || url, 300),
      url,
      snippet: clip(snippet, options.maxSnippetChars),
      ...(asString(record.publishedDate) ? { publishedDate: asString(record.publishedDate) } : {}),
    }];
  }).slice(0, options.maxResults);
  const costDollars = payload.costDollars as Record<string, unknown> | undefined;
  const cost = typeof costDollars?.total === 'number' && Number.isFinite(costDollars.total) ? costDollars.total : null;
  return { results, cost };
}

export async function searchTavily(
  provider: WebSearchProviderConfig,
  query: string,
  options: { maxResults: number; maxSnippetChars: number; timeoutMs: number; signal?: AbortSignal },
): Promise<ProviderSearchResponse> {
  const payload = await postJson({
    provider: 'tavily',
    url: `${provider.baseUrl.replace(/\/+$/, '')}/search`,
    headers: { authorization: `Bearer ${provider.apiKey}` },
    body: {
      query,
      search_depth: provider.mode,
      max_results: options.maxResults,
      include_answer: false,
      include_usage: true,
    },
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    // 432: plan credits exhausted, 433: pay-as-you-go limit reached.
    quotaStatuses: [402, 432, 433],
  }) as Record<string, unknown>;
  const rawResults = Array.isArray(payload.results) ? payload.results : [];
  const results = rawResults.flatMap((entry): WebSearchResult[] => {
    if (!entry || typeof entry !== 'object') return [];
    const record = entry as Record<string, unknown>;
    const url = safeHttpUrl(record.url);
    if (!url) return [];
    return [{
      title: clip(asString(record.title) || url, 300),
      url,
      snippet: clip(asString(record.content), options.maxSnippetChars),
      ...(asString(record.published_date) ? { publishedDate: asString(record.published_date) } : {}),
    }];
  }).slice(0, options.maxResults);
  const usage = payload.usage as Record<string, unknown> | undefined;
  const cost = typeof usage?.credits === 'number' && Number.isFinite(usage.credits) ? usage.credits : null;
  return { results, cost };
}
