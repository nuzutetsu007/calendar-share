'use strict';

const KEYS = {
  lock: (ip) => `famcal:rl:lock:${ip}`,
  fail: (ip) => `famcal:rl:fail:${ip}`,
  ok: (ip) => `famcal:rl:ok:${ip}`,
};

const LIMITS = {
  failMax: 5,
  failTtlSeconds: 900,
  lockTtlSeconds: 1800,
  okMax: 20,
  okTtlSeconds: 900,
};

class MemoryBackend {
  constructor(nowMs = () => Date.now()) {
    this.map = new Map();
    this.now = nowMs;
  }

  _liveEntry(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.map.delete(key);
      return null;
    }
    return entry;
  }

  async get(key) {
    const entry = this._liveEntry(key);
    return entry ? String(entry.value) : null;
  }

  async ttl(key) {
    const entry = this._liveEntry(key);
    if (!entry) return -2;
    return Math.max(1, Math.ceil((entry.expiresAt - this.now()) / 1000));
  }

  async incr(key, ttlSeconds) {
    let entry = this._liveEntry(key);
    if (!entry) {
      entry = { value: 0, expiresAt: this.now() + ttlSeconds * 1000 };
      this.map.set(key, entry);
    }
    entry.value += 1;
    return entry.value;
  }

  async set(key, value, ttlSeconds) {
    this.map.set(key, {
      value: String(value),
      expiresAt: this.now() + ttlSeconds * 1000,
    });
  }
}

class RedisRestBackend {
  constructor({ url, token, fetchImpl } = {}) {
    this.url = String(url || '').replace(/\/+$/, '');
    this.token = token;
    this.fetchImpl = fetchImpl || globalThis.fetch;
  }

  async command(command) {
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('fetch is not available');
    }
    const response = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
    });
    if (!response || !response.ok) {
      throw new Error('rate limit backend request failed');
    }
    const data = await response.json();
    if (data && Object.prototype.hasOwnProperty.call(data, 'error')) {
      throw new Error('rate limit backend error');
    }
    return data ? data.result : null;
  }

  async get(key) {
    const result = await this.command(['GET', key]);
    return result === null || result === undefined ? null : String(result);
  }

  async ttl(key) {
    const result = await this.command(['TTL', key]);
    return Number(result);
  }

  async incr(key, ttlSeconds) {
    const count = Number(await this.command(['INCR', key]));
    if (count === 1) {
      await this.command(['EXPIRE', key, ttlSeconds]);
    }
    return count;
  }

  async set(key, value, ttlSeconds) {
    await this.command(['SET', key, String(value), 'EX', ttlSeconds]);
  }
}

class RateLimiter {
  constructor(backend, { nowMs = () => Date.now() } = {}) {
    this.backend = backend;
    this.now = nowMs;
  }

  async checkLock(ip) {
    const key = KEYS.lock(ip);
    const value = await this.backend.get(key);
    if (value === null) return { locked: false, retryAfter: 0 };
    let ttl = await this.backend.ttl(key);
    if (!Number.isFinite(ttl) || ttl <= 0) ttl = LIMITS.lockTtlSeconds;
    return { locked: true, retryAfter: ttl };
  }

  async recordFailure(ip) {
    const count = await this.backend.incr(KEYS.fail(ip), LIMITS.failTtlSeconds);
    if (count >= LIMITS.failMax) {
      await this.backend.set(KEYS.lock(ip), '1', LIMITS.lockTtlSeconds);
      return { locked: true, retryAfter: LIMITS.lockTtlSeconds, failures: count };
    }
    return { locked: false, retryAfter: 0, failures: count };
  }

  async checkSuccess(ip) {
    const key = KEYS.ok(ip);
    const raw = await this.backend.get(key);
    const count = raw === null ? 0 : Number(raw);
    if (count >= LIMITS.okMax) {
      let ttl = await this.backend.ttl(key);
      if (!Number.isFinite(ttl) || ttl <= 0) ttl = LIMITS.okTtlSeconds;
      return { limited: true, retryAfter: ttl, successes: count };
    }
    return { limited: false, retryAfter: 0, successes: count };
  }

  async recordSuccess(ip) {
    const key = KEYS.ok(ip);
    const count = await this.backend.incr(key, LIMITS.okTtlSeconds);
    if (count > LIMITS.okMax) {
      let ttl = await this.backend.ttl(key);
      if (!Number.isFinite(ttl) || ttl <= 0) ttl = LIMITS.okTtlSeconds;
      return { limited: true, retryAfter: ttl, successes: count };
    }
    return { limited: false, retryAfter: 0, successes: count };
  }
}

function createRateLimiter({ env = process.env, fetchImpl, nowMs } = {}) {
  const upstashUrl = env.UPSTASH_REDIS_REST_URL;
  const upstashToken = env.UPSTASH_REDIS_REST_TOKEN;
  if (upstashUrl && upstashToken) {
    return new RateLimiter(
      new RedisRestBackend({ url: upstashUrl, token: upstashToken, fetchImpl }),
      { nowMs },
    );
  }
  return new RateLimiter(new MemoryBackend(nowMs), { nowMs });
}

// Shared in-memory fallback so limits persist across requests in one instance.
const defaultMemoryLimiter = new RateLimiter(new MemoryBackend());

function getRateLimiter() {
  const env = process.env;
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    return new RateLimiter(
      new RedisRestBackend({
        url: env.UPSTASH_REDIS_REST_URL,
        token: env.UPSTASH_REDIS_REST_TOKEN,
        fetchImpl: globalThis.fetch,
      }),
    );
  }
  return defaultMemoryLimiter;
}

module.exports = {
  KEYS,
  LIMITS,
  MemoryBackend,
  RedisRestBackend,
  RateLimiter,
  createRateLimiter,
  getRateLimiter,
};
