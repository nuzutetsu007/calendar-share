'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  KEYS,
  LIMITS,
  MemoryBackend,
  RateLimiter,
  createRateLimiter,
} = require('../lib/rate-limit');

test('5 failed attempts lock the IP for 30 minutes; lock expires afterwards', async () => {
  let now = 1_000_000;
  const limiter = createRateLimiter({ env: {}, nowMs: () => now });
  const ip = '203.0.113.1';

  for (let i = 1; i <= 4; i += 1) {
    const result = await limiter.recordFailure(ip);
    assert.equal(result.locked, false);
    assert.equal(result.failures, i);
    assert.deepEqual(await limiter.checkLock(ip), { locked: false, retryAfter: 0 });
  }

  const fifth = await limiter.recordFailure(ip);
  assert.equal(fifth.locked, true);
  assert.equal(fifth.retryAfter, LIMITS.lockTtlSeconds);
  assert.equal(fifth.retryAfter, 1800);

  const lock = await limiter.checkLock(ip);
  assert.equal(lock.locked, true);
  assert.equal(lock.retryAfter, 1800);

  now += 1799 * 1000;
  const almost = await limiter.checkLock(ip);
  assert.equal(almost.locked, true);
  assert.equal(almost.retryAfter, 1);

  now += 1000;
  assert.deepEqual(await limiter.checkLock(ip), { locked: false, retryAfter: 0 });
});

test('failure window expires after 15 minutes without locking', async () => {
  let now = 2_000_000;
  const limiter = createRateLimiter({ env: {}, nowMs: () => now });
  const ip = '203.0.113.2';

  for (let i = 0; i < 4; i += 1) await limiter.recordFailure(ip);
  now += 901 * 1000;
  const result = await limiter.recordFailure(ip);
  assert.equal(result.locked, false);
  assert.equal(result.failures, 1);
});

test('per-IP isolation for failures and locks', async () => {
  const limiter = createRateLimiter({ env: {}, nowMs: () => 3_000_000 });
  for (let i = 0; i < 5; i += 1) await limiter.recordFailure('203.0.113.3');
  assert.equal((await limiter.checkLock('203.0.113.3')).locked, true);
  assert.equal((await limiter.checkLock('203.0.113.4')).locked, false);
});

test('success cap allows 20 per 15 minutes and limits the 21st', async () => {
  let now = 4_000_000;
  const limiter = createRateLimiter({ env: {}, nowMs: () => now });
  const ip = '203.0.113.5';

  for (let i = 1; i <= 20; i += 1) {
    const pre = await limiter.checkSuccess(ip);
    assert.equal(pre.limited, false);
    const result = await limiter.recordSuccess(ip);
    assert.equal(result.limited, false);
    assert.equal(result.successes, i);
  }

  const pre = await limiter.checkSuccess(ip);
  assert.equal(pre.limited, true);
  assert.equal(pre.retryAfter, 900);

  const over = await limiter.recordSuccess(ip);
  assert.equal(over.limited, true);
  assert.equal(over.successes, 21);
  assert.equal(over.retryAfter, 900);

  now += 901 * 1000;
  const after = await limiter.checkSuccess(ip);
  assert.equal(after.limited, false);
});

test('memory backend stores required key names and TTLs', async () => {
  let now = 5_000_000;
  const backend = new MemoryBackend(() => now);
  const limiter = new RateLimiter(backend, { nowMs: () => now });
  const ip = '203.0.113.6';

  await limiter.recordFailure(ip);
  assert.equal(await backend.get(KEYS.fail(ip)), '1');
  assert.equal(await backend.ttl(KEYS.fail(ip)), 900);

  await limiter.recordSuccess(ip);
  assert.equal(await backend.get(KEYS.ok(ip)), '1');
  assert.equal(await backend.ttl(KEYS.ok(ip)), 900);

  for (let i = 0; i < 4; i += 1) await limiter.recordFailure(ip);
  assert.equal(await backend.get(KEYS.lock(ip)), '1');
  assert.equal(await backend.ttl(KEYS.lock(ip)), 1800);
  assert.equal(KEYS.fail(ip), 'famcal:rl:fail:203.0.113.6');
  assert.equal(KEYS.lock(ip), 'famcal:rl:lock:203.0.113.6');
  assert.equal(KEYS.ok(ip), 'famcal:rl:ok:203.0.113.6');
});

test('Upstash REST backend uses fetch with required commands, keys, and TTLs', async () => {
  const store = new Map();
  const expiries = new Map();
  const calls = [];
  let now = 6_000_000;

  function prune(key) {
    if (expiries.has(key) && expiries.get(key) <= now) {
      store.delete(key);
      expiries.delete(key);
    }
  }

  const fetchImpl = async (url, options) => {
    const command = JSON.parse(options.body);
    calls.push({ url, options, command });
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    const [name, key, ...args] = command;
    let result = null;
    prune(key);
    if (name === 'INCR') {
      const next = Number(store.get(key) || 0) + 1;
      store.set(key, next);
      result = next;
    } else if (name === 'EXPIRE') {
      expiries.set(key, now + Number(args[0]) * 1000);
      result = 1;
    } else if (name === 'GET') {
      result = store.has(key) ? String(store.get(key)) : null;
    } else if (name === 'TTL') {
      if (!store.has(key)) result = -2;
      else if (!expiries.has(key)) result = -1;
      else result = Math.max(1, Math.ceil((expiries.get(key) - now) / 1000));
    } else if (name === 'SET') {
      store.set(key, String(args[0]));
      expiries.set(key, now + Number(args[2]) * 1000);
      result = 'OK';
    }
    return { ok: true, json: async () => ({ result }) };
  };

  const env = {
    UPSTASH_REDIS_REST_URL: 'https://redis.example.test/',
    UPSTASH_REDIS_REST_TOKEN: 'test-token',
  };
  const limiter = createRateLimiter({ env, fetchImpl, nowMs: () => now });
  const ip = '203.0.113.7';

  for (let i = 0; i < 5; i += 1) await limiter.recordFailure(ip);

  const failIncrCalls = calls.filter(
    (call) => call.command[0] === 'INCR' && call.command[1] === `famcal:rl:fail:${ip}`,
  );
  assert.equal(failIncrCalls.length, 5);
  const failExpireCalls = calls.filter(
    (call) => call.command[0] === 'EXPIRE' && call.command[1] === `famcal:rl:fail:${ip}`,
  );
  assert.equal(failExpireCalls.length, 1);
  assert.equal(failExpireCalls[0].command[2], 900);

  const lockSet = calls.find(
    (call) => call.command[0] === 'SET' && call.command[1] === `famcal:rl:lock:${ip}`,
  );
  assert.ok(lockSet);
  assert.deepEqual(lockSet.command, ['SET', `famcal:rl:lock:${ip}`, '1', 'EX', 1800]);
  assert.equal(calls[0].url, 'https://redis.example.test');

  const lock = await limiter.checkLock(ip);
  assert.deepEqual(lock, { locked: true, retryAfter: 1800 });

  const okLimiter = createRateLimiter({ env, fetchImpl, nowMs: () => now });
  for (let i = 0; i < 20; i += 1) await okLimiter.recordSuccess('203.0.113.8');
  const capped = await okLimiter.checkSuccess('203.0.113.8');
  assert.equal(capped.limited, true);
  assert.equal(capped.retryAfter, 900);
});
