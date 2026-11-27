import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LoginThrottle } from '../src/lib/loginThrottle.js';

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

test('an address is refused after the configured number of failures until its window ends', () => {
  const time = clock();
  const throttle = new LoginThrottle({ maxFailures: 3, windowMs: 60_000, now: time.now });
  for (let i = 0; i < 2; i++) throttle.recordFailure('203.0.113.7');
  assert.equal(throttle.retryAfterMs('203.0.113.7'), 0, 'below the limit it may still try');
  throttle.recordFailure('203.0.113.7');
  assert.equal(throttle.retryAfterMs('203.0.113.7'), 60_000);
  time.advance(45_000);
  assert.equal(throttle.retryAfterMs('203.0.113.7'), 15_000, 'the window starts at the first failure');
  time.advance(15_000);
  assert.equal(throttle.retryAfterMs('203.0.113.7'), 0, 'allowed again once the window has elapsed');
});

test('failures are counted per address and a success clears only that address', () => {
  const time = clock();
  const throttle = new LoginThrottle({ maxFailures: 2, windowMs: 60_000, now: time.now });
  throttle.recordFailure('203.0.113.7');
  throttle.recordFailure('203.0.113.7');
  throttle.recordFailure('198.51.100.4');
  throttle.recordFailure('198.51.100.4');
  assert.ok(throttle.retryAfterMs('203.0.113.7') > 0);
  assert.equal(throttle.retryAfterMs('192.0.2.1'), 0, 'other addresses are not affected');
  throttle.recordSuccess('203.0.113.7');
  assert.equal(throttle.retryAfterMs('203.0.113.7'), 0);
  assert.ok(throttle.retryAfterMs('198.51.100.4') > 0);
});

test('a failure after an expired window starts a new window', () => {
  const time = clock();
  const throttle = new LoginThrottle({ maxFailures: 2, windowMs: 60_000, now: time.now });
  throttle.recordFailure('203.0.113.7');
  time.advance(61_000);
  throttle.recordFailure('203.0.113.7');
  assert.equal(throttle.retryAfterMs('203.0.113.7'), 0, 'the old failure no longer counts');
});

test('the number of tracked addresses stays bounded', () => {
  const time = clock();
  const throttle = new LoginThrottle({ maxFailures: 1, windowMs: 60_000, maxTrackedKeys: 3, now: time.now });
  for (const key of ['a', 'b', 'c', 'd']) throttle.recordFailure(key);
  assert.equal(throttle.retryAfterMs('a'), 0, 'the oldest address was forgotten to make room');
  for (const key of ['b', 'c', 'd']) assert.ok(throttle.retryAfterMs(key) > 0);
});
