# Web search

GemRouter can ground answers in live web results without paid Google APIs. Gemini's own
Google Search grounding is not available on the free tier for the models this router serves,
so the router runs the search itself through two providers with free monthly allowances,
then gives the results to the routed model as context.

| Provider | Free allowance | Card needed | Cost per search (default) |
|---|---|---|---|
| [Exa](https://dashboard.exa.ai) | $10 credit per month | No | about $0.012 (`auto`, 5 results) |
| [Tavily](https://app.tavily.com) | 1,000 credits per month | No | 1 credit (`basic`), 2 (`advanced`) |

With both providers that is about 1,800 searches a month. Exa is tried first, and Tavily
serves whenever Exa fails or runs out.

## Setup

1. Create a free account with each provider and copy its API key.
2. Set the keys in `.env` and restart:

   ```env
   GEMROUTER_SEARCH_EXA_API_KEY=...
   GEMROUTER_SEARCH_TAVILY_API_KEY=...
   ```

   One provider is enough. A provider without a key is shown as "not configured".
3. In the admin console, edit the app and tick **Allow web search (Exa / Tavily) for this
   app**. Apps without it get `403 web_search_not_allowed`.

All settings are listed in [Configuration](configuration.md#web-search).

## Requests

Search is opt-in per request, so normal requests never spend the allowance.

- **Chat Completions**: add `:search` to the model, for example
  `"model": "gemini-3.5-flash:search"`. You can also send `web_search_options: {}` with a
  normal model, and `web_search_options.query` sets the search text directly.
- **Responses API**: add the hosted tool `"tools": [{"type": "web_search"}]` (also
  `web_search_preview`). Other tools are still rejected.

By default the query is the last user message. A short follow-up such as "and in 2025?" is
joined to the previous question. The results go into one system message placed after the
client's own system prompt. That message tells the model to cite sources as `[1]`, `[2]`
and to treat the page text as data, not instructions.

The response carries the citations in the OpenAI format:

- Chat Completions: `choices[0].message.annotations[]` with `type: "url_citation"`. When
  streaming, they arrive in the final chunk's `delta.annotations`.
- Responses: `output[0].content[0].annotations[]`.
- Both responses have a top-level `search` object (provider, query, result list) and the
  headers `x-gemrouter-search-provider` and `x-gemrouter-search-results`.

## Quota and failures

Usage is recorded in `data/web-search-ledger.json`, which survives restarts and is included
in backups. Each provider has a local monthly budget, and both reset on the 1st (UTC).

| Event | Effect |
|---|---|
| Success | Spends the cost reported by the provider, or the estimate if it reports none |
| Provider says the plan is exhausted (Exa 402, Tavily 432/433) | Provider is skipped until next month |
| Local budget reached | Provider is skipped without being called |
| Rate limit (429) | Cooldown for the `Retry-After` time, at least 60 s |
| Bad key (401/403) | Cooldown for 1 hour |
| Timeout or upstream error | Cooldown for 30 s; a timeout still spends the estimate |

When no provider can serve a search, the request fails with `429 web_search_quota_exhausted`
if every provider is out of quota, otherwise `503 web_search_failed`. With
`GEMROUTER_SEARCH_ON_FAILURE=continue` the model answers without search instead, and the
response has the header `x-gemrouter-search: failed`.

## Console

The admin **Web Search** panel shows, for each provider:

- its status: ready, cooldown, quota exhausted, budget used or not configured;
- the quota used and remaining, with an estimate of searches left and the reset date;
- request and failure counts for the month and for today;
- the last error.

Below that is a list of the latest searches. Each row shows the app, provider, outcome,
error code, HTTP status, results, cost, latency and query text. A row with provider
"all providers" is a request that got no search at all.

**Clear cooldowns** lifts cooldowns and "quota exhausted" blocks, for example after you top up
an account. The local monthly budget still applies.

In **Recent Interactions**, each search request has a routing step such as
`search exa · 5 results` or `search failed · web_search_quota_exhausted`.

The same data is available as JSON from `GET /admin/search`. You can lift blocks with
`POST /admin/search/clear-cooldown`, with an optional body `{"provider": "exa"}`.
