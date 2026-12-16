import path from 'node:path';

import type { WebSearchConfig, WebSearchProviderConfig, WebSearchProviderId } from './types.js';

type Env = Record<string, string | undefined>;

function pick(env: Env, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = env[key];
    if (value && value.trim()) return value.trim();
  }
  return undefined;
}

function readPositive(env: Env, fallback: number, ...keys: string[]): number {
  const value = Number(pick(env, ...keys));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// Exa bills per request plus page contents; the upstream `costDollars.total` replaces
// this estimate after each call. Lite/instant searches are cheaper than auto/fast.
function exaEstimatedCost(mode: string, maxResults: number): number {
  const base = mode === 'lite' || mode === 'instant' ? 0.004 : 0.007;
  return Number((base + maxResults * 0.001).toFixed(4));
}

function tavilyEstimatedCost(mode: string): number {
  return mode === 'advanced' ? 2 : 1;
}

export function readWebSearchConfig(env: Env, rootDir: string): WebSearchConfig {
  const maxResults = Math.min(10, Math.max(1, Math.floor(readPositive(env, 5, 'GEMROUTER_SEARCH_MAX_RESULTS'))));
  const exaMode = (pick(env, 'GEMROUTER_SEARCH_EXA_TYPE') ?? 'auto').toLowerCase();
  const tavilyMode = (pick(env, 'GEMROUTER_SEARCH_TAVILY_DEPTH') ?? 'basic').toLowerCase();
  const available: Record<WebSearchProviderId, WebSearchProviderConfig> = {
    exa: {
      id: 'exa',
      apiKey: pick(env, 'GEMROUTER_SEARCH_EXA_API_KEY', 'EXA_API_KEY') ?? '',
      baseUrl: pick(env, 'GEMROUTER_SEARCH_EXA_BASE_URL') ?? 'https://api.exa.ai',
      mode: exaMode,
      monthlyBudget: readPositive(env, 10, 'GEMROUTER_SEARCH_EXA_MONTHLY_BUDGET_USD'),
      unit: 'usd',
      estimatedCost: exaEstimatedCost(exaMode, maxResults),
    },
    tavily: {
      id: 'tavily',
      apiKey: pick(env, 'GEMROUTER_SEARCH_TAVILY_API_KEY', 'TAVILY_API_KEY') ?? '',
      baseUrl: pick(env, 'GEMROUTER_SEARCH_TAVILY_BASE_URL') ?? 'https://api.tavily.com',
      mode: tavilyMode,
      monthlyBudget: readPositive(env, 1000, 'GEMROUTER_SEARCH_TAVILY_MONTHLY_CREDITS'),
      unit: 'credits',
      estimatedCost: tavilyEstimatedCost(tavilyMode),
    },
  };
  const order = (pick(env, 'GEMROUTER_SEARCH_PROVIDER_ORDER') ?? 'exa,tavily')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value): value is WebSearchProviderId => value === 'exa' || value === 'tavily');
  const providers = [...new Set(order.length > 0 ? order : ['exa', 'tavily'] as WebSearchProviderId[])]
    .map((id) => available[id]);
  return {
    providers,
    maxResults,
    timeoutMs: readPositive(env, 12_000, 'GEMROUTER_SEARCH_TIMEOUT_MS'),
    maxSnippetChars: Math.floor(readPositive(env, 1_200, 'GEMROUTER_SEARCH_MAX_SNIPPET_CHARS')),
    ledgerPath: path.resolve(rootDir, pick(env, 'GEMROUTER_SEARCH_LEDGER_PATH') ?? 'data/web-search-ledger.json'),
    onFailure: pick(env, 'GEMROUTER_SEARCH_ON_FAILURE')?.toLowerCase() === 'continue' ? 'continue' : 'error',
  };
}
