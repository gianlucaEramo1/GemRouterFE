import type { LLMMessage } from '../llm/types.js';
import { buildWebSearchContext, buildWebSearchQuery, injectWebSearchContext } from './augment.js';
import { WebSearchError, type WebSearchService } from './service.js';
import type { WebSearchConfig, WebSearchInteractionSummary, WebSearchResult } from './types.js';

/** Request-level failure, mapped to an OpenAI-style HTTP error by the route. */
export class WebSearchRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: number,
    readonly summary?: WebSearchInteractionSummary,
  ) {
    super(message);
    this.name = 'WebSearchRequestError';
  }
}

export interface PreparedWebSearch {
  /** Messages sent to the model: the client's turns plus one system turn with the results. */
  messages: LLMMessage[];
  results: WebSearchResult[];
  summary: WebSearchInteractionSummary;
  /** `search` extension returned to the client. */
  meta: Record<string, unknown>;
  headers: Record<string, string>;
}

export async function prepareWebSearch(input: {
  service: WebSearchService;
  onFailure: WebSearchConfig['onFailure'];
  enabledForApp: boolean;
  app: { id: string; name: string };
  requestId?: string;
  messages: LLMMessage[];
  explicitQuery?: string;
  signal?: AbortSignal;
  now?: () => Date;
}): Promise<PreparedWebSearch> {
  if (!input.enabledForApp) {
    throw new WebSearchRequestError('web_search_not_allowed', `Web search is not enabled for app ${input.app.name}`, 403);
  }
  const query = buildWebSearchQuery(input.messages, input.explicitQuery);
  if (!query) {
    throw new WebSearchRequestError('web_search_empty_query', 'Web search needs a user message or web_search_options.query', 400);
  }
  try {
    const outcome = await input.service.search(query, {
      requestId: input.requestId,
      appId: input.app.id,
      appName: input.app.name,
      signal: input.signal,
    });
    const context = buildWebSearchContext({
      query,
      provider: outcome.provider,
      results: outcome.results,
      retrievedAt: input.now?.() ?? new Date(),
    });
    return {
      messages: injectWebSearchContext(input.messages, context),
      results: outcome.results,
      summary: {
        status: 'succeeded',
        provider: outcome.provider,
        results: outcome.results.length,
        cost: outcome.cost,
        unit: outcome.unit,
        attempts: outcome.attempts.map(({ provider, status, code }) => ({ provider, status, code })),
      },
      meta: {
        provider: outcome.provider,
        query,
        results: outcome.results.map((result) => ({
          title: result.title,
          url: result.url,
          ...(result.publishedDate ? { published_date: result.publishedDate } : {}),
        })),
      },
      headers: {
        'x-gemrouter-search': 'ok',
        'x-gemrouter-search-provider': outcome.provider,
        'x-gemrouter-search-results': String(outcome.results.length),
      },
    };
  } catch (error) {
    if (!(error instanceof WebSearchError)) throw error;
    const summary: WebSearchInteractionSummary = {
      status: 'failed',
      code: error.code,
      attempts: error.attempts.map(({ provider, status, code }) => ({ provider, status, code })),
    };
    // A missing configuration is an operator error: never hide it behind an unsearched answer.
    if (input.onFailure === 'continue' && error.code !== 'web_search_not_configured') {
      return {
        messages: input.messages,
        results: [],
        summary,
        meta: { provider: null, query, results: [], error: error.code },
        headers: { 'x-gemrouter-search': 'failed', 'x-gemrouter-search-error': error.code },
      };
    }
    throw new WebSearchRequestError(error.code, error.message, error.statusCode, summary);
  }
}
