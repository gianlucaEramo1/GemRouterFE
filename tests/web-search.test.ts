import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

import { parseChatCompletionsRequest, parseResponsesRequest } from '../src/lib/openai.js';
import {
  buildWebSearchQuery,
  chatCompletionAnnotations,
  injectWebSearchContext,
  responsesAnnotations,
} from '../src/search/augment.js';
import { readWebSearchConfig } from '../src/search/config.js';
import { searchExa, searchTavily, WebSearchProviderError } from '../src/search/providers.js';
import { prepareWebSearch, WebSearchRequestError } from '../src/search/requests.js';
import { createWebSearchService, WebSearchError } from '../src/search/service.js';
import type { WebSearchConfig, WebSearchProviderConfig } from '../src/search/types.js';
import { AppStore } from '../src/store/appStore.js';

const workDirs: string[] = [];
const realFetch = globalThis.fetch;

after(() => {
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'gemrouter-web-search-'));
  workDirs.push(dir);
  return dir;
}

function makeConfig(overrides: Partial<Record<'exaKey' | 'tavilyKey', string>> = {}): WebSearchConfig {
  const config = readWebSearchConfig({
    GEMROUTER_SEARCH_EXA_API_KEY: overrides.exaKey ?? 'exa-test-key',
    GEMROUTER_SEARCH_TAVILY_API_KEY: overrides.tavilyKey ?? 'tvly-test-key',
  }, tempDir());
  return config;
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

const RESULTS = [
  { title: 'Alpha', url: 'https://alpha.example/a', snippet: 'alpha snippet' },
  { title: 'Beta', url: 'https://beta.example/b', snippet: 'beta snippet' },
];

describe('web search providers', () => {
  it('maps Exa results and the upstream cost', async () => {
    const config = makeConfig();
    const exa = config.providers.find((provider) => provider.id === 'exa') as WebSearchProviderConfig;
    let sentBody: Record<string, unknown> = {};
    let sentHeaders: Headers | null = null;
    globalThis.fetch = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body));
      sentHeaders = new Headers(init?.headers);
      return jsonResponse(200, {
        results: [
          { title: 'Alpha', url: 'https://alpha.example/a', highlights: ['first', 'second'], publishedDate: '2026-12-01' },
          { title: 'Bad', url: 'javascript:alert(1)' },
        ],
        costDollars: { total: 0.009 },
      });
    };
    const response = await searchExa(exa, 'latest news', { maxResults: 5, maxSnippetChars: 500, timeoutMs: 1000 });
    assert.equal(sentBody.query, 'latest news');
    assert.equal(sentBody.numResults, 5);
    assert.equal(sentHeaders!.get('x-api-key'), 'exa-test-key');
    assert.equal(response.cost, 0.009);
    assert.deepEqual(response.results, [
      { title: 'Alpha', url: 'https://alpha.example/a', snippet: 'first … second', publishedDate: '2026-12-01' },
    ]);
  });

  it('classifies Tavily plan exhaustion, rate limits and bad keys', async () => {
    const config = makeConfig();
    const tavily = config.providers.find((provider) => provider.id === 'tavily') as WebSearchProviderConfig;
    const options = { maxResults: 3, maxSnippetChars: 200, timeoutMs: 1000 };
    const cases: Array<[Response, string]> = [
      [jsonResponse(432, { detail: { error: 'This request exceeds your plan\'s set usage limit.' } }), 'quota_exhausted'],
      [jsonResponse(429, { detail: { error: 'Rate limit exceeded' } }, { 'retry-after': '7' }), 'rate_limited'],
      [jsonResponse(401, { detail: { error: 'Unauthorized: missing or invalid API key.' } }), 'auth_failed'],
      [jsonResponse(500, {}), 'upstream_error'],
    ];
    for (const [response, code] of cases) {
      globalThis.fetch = async () => response;
      await assert.rejects(searchTavily(tavily, 'q', options), (error: unknown) => {
        assert.ok(error instanceof WebSearchProviderError);
        assert.equal(error.code, code);
        if (code === 'rate_limited') assert.equal(error.retryAfterMs, 7000);
        return true;
      });
    }
  });
});

describe('web search service', () => {
  it('falls back to Tavily when Exa reports exhausted credits and then skips Exa for the month', async () => {
    const config = makeConfig();
    let now = Date.UTC(2026, 11, 16, 10, 0, 0);
    const calls: string[] = [];
    const service = createWebSearchService(config, {
      now: () => now,
      calls: {
        exa: async () => {
          calls.push('exa');
          throw new WebSearchProviderError('quota_exhausted', 'credits exhausted', 402);
        },
        tavily: async () => {
          calls.push('tavily');
          return { results: RESULTS, cost: 1 };
        },
      },
    });

    const first = await service.search('who won', { appId: 'app_1', appName: 'demo', requestId: 'req-1' });
    assert.equal(first.provider, 'tavily');
    assert.deepEqual(first.attempts.map((attempt) => `${attempt.provider}:${attempt.status}:${attempt.code}`), [
      'exa:failed:quota_exhausted',
      'tavily:succeeded:ok',
    ]);

    const second = await service.search('again', {});
    assert.equal(second.provider, 'tavily');
    assert.deepEqual(calls, ['exa', 'tavily', 'tavily'], 'a depleted provider is not called again this month');
    assert.equal(second.attempts[0]?.code, 'quota_exhausted');
    assert.equal(second.attempts[0]?.status, 'skipped');

    const snapshot = service.snapshot() as { providers: Array<Record<string, unknown>>; recent: Array<Record<string, unknown>> };
    const exa = snapshot.providers.find((provider) => provider.id === 'exa')!;
    const tavily = snapshot.providers.find((provider) => provider.id === 'tavily')!;
    assert.equal(exa.status, 'depleted');
    assert.equal(exa.monthFailures, 1);
    assert.equal(tavily.status, 'ready');
    assert.equal(tavily.used, 2);
    assert.equal(tavily.remaining, 998);
    assert.equal(tavily.todayRequests, 2);
    assert.deepEqual(snapshot.recent.map((event) => `${event.provider}:${event.status}`), [
      'tavily:succeeded', 'tavily:succeeded', 'exa:failed',
    ]);
    assert.equal(snapshot.recent[2]?.appName, 'demo');
    assert.equal(snapshot.recent[2]?.queryExcerpt, 'who won');

    // The allowance and the provider-reported depletion both reset on the 1st (UTC).
    now = Date.UTC(2027, 0, 1, 0, 5, 0);
    const rolled = service.snapshot() as { providers: Array<Record<string, unknown>> };
    assert.equal(rolled.providers.find((provider) => provider.id === 'exa')!.status, 'ready');
    assert.equal(rolled.providers.find((provider) => provider.id === 'tavily')!.used, 0);
  });

  it('persists usage across restarts', async () => {
    const config = makeConfig({ exaKey: '' });
    const service = createWebSearchService(config, { calls: { tavily: async () => ({ results: RESULTS, cost: 2 }) } });
    await service.search('persist me');
    const reloaded = createWebSearchService(config);
    const snapshot = reloaded.snapshot() as { providers: Array<Record<string, unknown>> };
    assert.equal(snapshot.providers.find((provider) => provider.id === 'tavily')!.used, 2);
    assert.match(readFileSync(config.ledgerPath, 'utf8'), /persist me/);
  });

  it('stops at the local monthly budget without calling the provider', async () => {
    const config = makeConfig({ exaKey: '' });
    config.providers.find((provider) => provider.id === 'tavily')!.monthlyBudget = 2;
    let calls = 0;
    const service = createWebSearchService(config, {
      calls: { tavily: async () => { calls += 1; return { results: [], cost: 1 }; } },
    });
    await service.search('one');
    await service.search('two');
    await assert.rejects(service.search('three'), (error: unknown) => {
      assert.ok(error instanceof WebSearchError);
      assert.equal(error.code, 'web_search_quota_exhausted');
      assert.equal(error.statusCode, 429);
      return true;
    });
    assert.equal(calls, 2);
    const snapshot = service.snapshot() as { providers: Array<Record<string, unknown>>; recent: Array<Record<string, unknown>> };
    assert.equal(snapshot.providers.find((provider) => provider.id === 'tavily')!.status, 'budget_exhausted');
    assert.equal(snapshot.recent[0]?.provider, null, 'the request-level failure is logged for the console');
    assert.equal(snapshot.recent[0]?.code, 'web_search_quota_exhausted');
  });

  it('cools a rate-limited provider down and lets an operator clear it', async () => {
    const config = makeConfig({ exaKey: '' });
    let fail = true;
    const service = createWebSearchService(config, {
      calls: {
        tavily: async () => {
          if (fail) throw new WebSearchProviderError('rate_limited', 'slow down', 429, 5_000);
          return { results: RESULTS, cost: 1 };
        },
      },
    });
    await assert.rejects(service.search('q'), (error: unknown) => error instanceof WebSearchError && error.code === 'web_search_failed');
    fail = false;
    await assert.rejects(service.search('q'), (error: unknown) => (
      error instanceof WebSearchError && error.attempts[0]?.code === 'cooldown_rate_limited'
    ));
    service.clearCooldown();
    assert.equal((await service.search('q')).provider, 'tavily');
  });

  it('reports an unconfigured service', async () => {
    const service = createWebSearchService(makeConfig({ exaKey: '', tavilyKey: '' }));
    assert.equal(service.isConfigured(), false);
    await assert.rejects(service.search('q'), (error: unknown) => error instanceof WebSearchError && error.code === 'web_search_not_configured');
  });
});

describe('web search request preparation', () => {
  const messages = [
    { role: 'system' as const, content: 'Be brief.' },
    { role: 'user' as const, content: 'What changed in the Gemini API pricing this month?' },
  ];

  it('injects the results after the system prompt and returns citation metadata', async () => {
    const service = createWebSearchService(makeConfig({ exaKey: '' }), {
      calls: { tavily: async () => ({ results: RESULTS, cost: 1 }) },
    });
    const prepared = await prepareWebSearch({
      service,
      onFailure: 'error',
      enabledForApp: true,
      app: { id: 'app_1', name: 'demo' },
      messages,
      now: () => new Date('2026-12-16T00:00:00Z'),
    });
    assert.equal(prepared.messages.length, 3);
    assert.equal(prepared.messages[1]?.role, 'system');
    assert.match(prepared.messages[1]!.content, /retrieved 2026-12-16/);
    assert.match(prepared.messages[1]!.content, /\[2\] Beta\nURL: https:\/\/beta\.example\/b/);
    assert.equal(prepared.summary.provider, 'tavily');
    assert.equal(prepared.headers['x-gemrouter-search-provider'], 'tavily');
  });

  it('rejects apps without permission and, by default, failed searches', async () => {
    const service = createWebSearchService(makeConfig({ exaKey: '' }), {
      calls: { tavily: async () => { throw new WebSearchProviderError('upstream_error', 'boom', 502); } },
    });
    await assert.rejects(prepareWebSearch({ service, onFailure: 'error', enabledForApp: false, app: { id: 'a', name: 'a' }, messages }),
      (error: unknown) => error instanceof WebSearchRequestError && error.statusCode === 403);
    await assert.rejects(prepareWebSearch({ service, onFailure: 'error', enabledForApp: true, app: { id: 'a', name: 'a' }, messages }),
      (error: unknown) => error instanceof WebSearchRequestError && error.code === 'web_search_failed' && error.summary?.status === 'failed');
    service.clearCooldown();
    const degraded = await prepareWebSearch({ service, onFailure: 'continue', enabledForApp: true, app: { id: 'a', name: 'a' }, messages });
    assert.equal(degraded.messages, messages, 'continue mode answers without search context');
    assert.equal(degraded.headers['x-gemrouter-search'], 'failed');
  });
});

describe('web search prompt helpers', () => {
  it('builds queries from the latest user turn and short follow-ups', () => {
    assert.equal(buildWebSearchQuery([{ role: 'user', content: '  weather   in Rome  ' }]), 'weather in Rome');
    assert.equal(buildWebSearchQuery([
      { role: 'user', content: 'Who won the 2026 Italian Grand Prix?' },
      { role: 'assistant', content: '...' },
      { role: 'user', content: 'and in 2025?' },
    ]), 'Who won the 2026 Italian Grand Prix? and in 2025?');
    assert.equal(buildWebSearchQuery([{ role: 'user', content: 'ignored' }], 'explicit query'), 'explicit query');
    assert.ok(buildWebSearchQuery([{ role: 'user', content: 'word '.repeat(200) }]).length <= 380);
  });

  it('turns [n] markers into url_citation annotations for both API shapes', () => {
    const text = 'Prices changed [1]. Both agree [1, 2]. Unknown [9].';
    const chat = chatCompletionAnnotations(text, RESULTS);
    assert.equal(chat.length, 3);
    assert.deepEqual(chat[0], {
      type: 'url_citation',
      url_citation: { start_index: 15, end_index: 18, url: 'https://alpha.example/a', title: 'Alpha' },
    });
    assert.equal(text.slice(15, 18), '[1]');
    const responses = responsesAnnotations(text, RESULTS);
    assert.equal(responses[2]?.url, 'https://beta.example/b');
    assert.equal(responses[2]?.type, 'url_citation');
  });

  it('places context after the system turns even when there are none', () => {
    const injected = injectWebSearchContext([{ role: 'user', content: 'hi' }], 'ctx');
    assert.deepEqual(injected.map((message) => message.role), ['system', 'user']);
  });
});

describe('web search request parsing', () => {
  it('recognises the :search suffix and web_search_options on chat completions', () => {
    const suffixed = parseChatCompletionsRequest({ model: 'gemini-3.5-flash:search', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(suffixed.model, 'gemini-3.5-flash');
    assert.equal(suffixed.webSearch, true);
    const options = parseChatCompletionsRequest({
      model: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'hi' }],
      web_search_options: { query: 'explicit' },
    });
    assert.equal(options.webSearch, true);
    assert.equal(options.webSearchQuery, 'explicit');
    const plain = parseChatCompletionsRequest({ model: 'gemini-3.5-flash', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(plain.webSearch, false);
    assert.throws(() => parseChatCompletionsRequest({ model: ':search', messages: [{ role: 'user', content: 'hi' }] }));
  });

  it('accepts only the hosted web_search tool on the Responses API', () => {
    const parsed = parseResponsesRequest({ model: 'gemini-3.5-flash', input: 'hi', tools: [{ type: 'web_search_preview' }] });
    assert.equal(parsed.webSearch, true);
    assert.throws(() => parseResponsesRequest({ model: 'gemini-3.5-flash', input: 'hi', tools: [{ type: 'function', name: 'x' }] }),
      /Tool calling is not supported/);
  });
});

describe('web search app permission', () => {
  it('defaults to disabled and persists updates', () => {
    const filePath = path.join(tempDir(), 'apps.json');
    const store = new AppStore(filePath);
    const record = store.create({
      name: 'search-app', rawKey: 'key-search', allowedOrigins: ['*'], allowedModels: [], modelAccess: 'custom',
      sessionNamespace: 'search', rateLimitPerMinute: 0, maxConcurrency: 0,
    }).record;
    assert.equal(record.webSearchEnabled, false);
    store.update(record.id, { webSearchEnabled: true });
    assert.equal(new AppStore(filePath).findById(record.id)?.webSearchEnabled, true);
  });
});

describe('semantic output keeps cited prose', () => {
  it('does not mistake [n] citations for a JSON payload in text mode', async () => {
    const { normalizeSemanticOutput } = await import('../src/lib/semantics.js');
    const cited = 'Prices changed on Dec 1 [1], with new models [2].';
    assert.equal(normalizeSemanticOutput(cited), cited);
    assert.equal(normalizeSemanticOutput('[1] reports a price change.'), '[1] reports a price change.');
    assert.equal(normalizeSemanticOutput('See [1][2].'), 'See [1][2].');
    // Whole-reply JSON and embedded objects are still normalized as before.
    assert.equal(normalizeSemanticOutput('[1, 2, 3]'), '[1,2,3]');
    assert.equal(normalizeSemanticOutput('```json\n{"a": 1}\n```'), '{"a":1}');
    assert.equal(normalizeSemanticOutput('Here it is: {"a": 1}'), '{"a":1}');
    // An array inside a ```json block is an explicit payload even with prose around it.
    assert.equal(normalizeSemanticOutput('Results:\n```json\n["apple", "pear"]\n```'), '["apple","pear"]');
    assert.equal(normalizeSemanticOutput('Per [1]:\n```json\n[1, 2]\n```\nDone.'), '[1,2]');
    assert.equal(normalizeSemanticOutput("Results:\n```json\n['apple', 'pear',]\n```"), '["apple","pear"]');
    // ...but not inside another language's block, or a bare checklist.
    assert.equal(normalizeSemanticOutput('Run:\n```python\nx = [1, 2]\n```'), 'Run:\n```python\nx = [1, 2]\n```');
    assert.equal(normalizeSemanticOutput('To do:\n- [ ] milk\n- [x] bills'), 'To do:\n- [ ] milk\n- [x] bills');
    // An explicit JSON response format keeps extracting any value.
    assert.equal(normalizeSemanticOutput('Result: [1]', { outputMode: 'json' } as never), '[1]');
  });
});
