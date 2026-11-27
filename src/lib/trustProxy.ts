/**
 * Fastify `trustProxy` option for a fixed number of reverse proxies.
 *
 * With `hops` proxies in front of the router, the last `hops` addresses of the
 * X-Forwarded-For chain were written by them and can be trusted; anything
 * further left was supplied by the client and is ignored. 0 trusts nothing.
 */
export function trustProxyOption(hops: number): false | ((address: string, hop: number) => boolean) {
  const trusted = Math.floor(hops);
  if (!Number.isFinite(trusted) || trusted <= 0) return false;
  return (_address, hop) => hop < trusted;
}
