import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import { trustProxyOption } from '../src/lib/trustProxy.js';

async function seen(t: TestContext, hops: number, headers: Record<string, string>) {
  const app = Fastify({ trustProxy: trustProxyOption(hops) });
  t.after(() => app.close());
  app.get('/', async (request) => ({ ip: request.ip, protocol: request.protocol }));
  const response = await app.inject({ url: '/', headers, remoteAddress: '172.18.0.1' });
  return response.json() as { ip: string; protocol: string };
}

test('without trusted proxies the socket address is used and forwarded headers are ignored', async (t) => {
  assert.deepEqual(await seen(t, 0, { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' }),
    { ip: '172.18.0.1', protocol: 'http' });
});

test('one trusted proxy yields the address it appended and its protocol', async (t) => {
  assert.deepEqual(await seen(t, 1, { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' }),
    { ip: '203.0.113.9', protocol: 'https' });
});

test('addresses prepended by the client cannot replace the one written by the proxy', async (t) => {
  const result = await seen(t, 1, { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' });
  assert.equal(result.ip, '203.0.113.9');
});

test('direct requests without forwarded headers keep the socket address', async (t) => {
  assert.equal((await seen(t, 1, {})).ip, '172.18.0.1');
});
