'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const auth = require('../lib/auth');
const loginHandler = require('../api/login');
const logoutHandler = require('../api/logout');
const eventsHandler = require('../api/events');

const ENV_KEYS = ['PASSCODE', 'AUTH_SECRET', 'ICS_URL', 'ICS_URLS'];

function saveEnv() {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  return saved;
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    end(chunk) {
      if (typeof chunk === 'string' && chunk.length > 0) {
        this.body = JSON.parse(chunk);
      } else {
        this.body = null;
      }
    },
  };
}

function createLoginReq(ip, code, method = 'POST') {
  return {
    method,
    headers: { 'x-forwarded-for': `${ip}, 10.0.0.1` },
    body: { code },
  };
}

test('verifyPasscode accepts only the exact 6-digit passcode', () => {
  assert.equal(auth.verifyPasscode('123456', '123456'), true);
  assert.equal(auth.verifyPasscode('123457', '123456'), false);
  assert.equal(auth.verifyPasscode('12345', '123456'), false);
  assert.equal(auth.verifyPasscode('1234567', '123456'), false);
  assert.equal(auth.verifyPasscode('abcdef', '123456'), false);
  assert.equal(auth.verifyPasscode(null, '123456'), false);
  assert.equal(auth.verifyPasscode('123456', '12345'), false);
  assert.equal(auth.verifyPasscode('123456', 'abcdef'), false);
});

test('signToken/verifyToken round-trip carries 7-day iat/exp payload', () => {
  const nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const token = auth.signToken('test-secret-value', nowMs);
  const parts = token.split('.');
  assert.equal(parts.length, 2);
  const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  assert.equal(payload.iat, Math.floor(nowMs / 1000));
  assert.equal(payload.exp - payload.iat, 604800);

  const verified = auth.verifyToken(token, 'test-secret-value', nowMs + 1000);
  assert.deepEqual(verified, payload);

  assert.equal(auth.verifyToken(token, 'wrong-secret', nowMs + 1000), null);
  assert.equal(auth.verifyToken(`${token}x`, 'test-secret-value', nowMs + 1000), null);
  assert.equal(auth.verifyToken(token, 'test-secret-value', nowMs + 604800 * 1000), null);
  assert.equal(auth.verifyToken('garbage', 'test-secret-value', nowMs), null);
  assert.equal(auth.verifyToken(null, 'test-secret-value', nowMs), null);
});

test('session cookies have required security attributes', () => {
  const cookie = auth.createSessionCookie('abc.def');
  assert.match(cookie, /^famcal_session=abc\.def;/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /Max-Age=604800/);

  const cleared = auth.clearSessionCookie();
  assert.match(cleared, /^famcal_session=;/);
  assert.match(cleared, /HttpOnly/);
  assert.match(cleared, /Secure/);
  assert.match(cleared, /SameSite=Lax/);
  assert.match(cleared, /Path=\//);
  assert.match(cleared, /Max-Age=0/);
});

test('parseCookies handles multiple cookies and getSessionFromRequest validates token', () => {
  const nowMs = Date.now();
  const token = auth.signToken('secret-123', nowMs);
  const parsed = auth.parseCookies(`foo=bar; famcal_session=${token}; other=a%20b`);
  assert.equal(parsed.foo, 'bar');
  assert.equal(parsed.famcal_session, token);
  assert.equal(parsed.other, 'a b');

  const req = { headers: { cookie: `foo=bar; famcal_session=${token}` } };
  const session = auth.getSessionFromRequest(req, { AUTH_SECRET: 'secret-123' });
  assert.ok(session);
  assert.equal(session.exp - session.iat, 604800);
  assert.equal(auth.getSessionFromRequest(req, { AUTH_SECRET: 'other' }), null);
  assert.equal(auth.getSessionFromRequest({ headers: {} }, { AUTH_SECRET: 'secret-123' }), null);
});

test('POST /api/login rejects non-POST and unconfigured environment', async () => {
  const saved = saveEnv();
  try {
    let res = createMockRes();
    await loginHandler({ method: 'GET', headers: {} }, res);
    assert.equal(res.statusCode, 405);

    delete process.env.PASSCODE;
    delete process.env.AUTH_SECRET;
    res = createMockRes();
    await loginHandler(createLoginReq('192.0.2.10', '123456'), res);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { error: 'not_configured' });
  } finally {
    restoreEnv(saved);
  }
});

test('POST /api/login success sets session cookie and invalid code returns 401', async () => {
  const saved = saveEnv();
  try {
    process.env.PASSCODE = '246810';
    process.env.AUTH_SECRET = 'unit-test-secret';
    delete process.env.ICS_URL;
    delete process.env.ICS_URLS;

    let res = createMockRes();
    await loginHandler(createLoginReq('192.0.2.20', '246810'), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true });
    const setCookie = res.headers['set-cookie'];
    assert.ok(setCookie);
    assert.match(setCookie, /^famcal_session=[^;]+;/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Max-Age=604800/);

    const token = setCookie.match(/^famcal_session=([^;]+)/)[1];
    assert.ok(auth.verifyToken(token, 'unit-test-secret'));

    const started = Date.now();
    res = createMockRes();
    await loginHandler(createLoginReq('192.0.2.21', '000000'), res);
    const elapsed = Date.now() - started;
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { error: 'invalid' });
    assert.equal(res.headers['set-cookie'], undefined);
    assert.ok(elapsed >= 280, `expected failure delay, got ${elapsed}ms`);
  } finally {
    restoreEnv(saved);
  }
});

test('POST /api/login locks IP after 5 failed attempts', async () => {
  const saved = saveEnv();
  try {
    process.env.PASSCODE = '135790';
    process.env.AUTH_SECRET = 'unit-test-secret';

    let lastRes;
    for (let i = 0; i < 5; i += 1) {
      lastRes = createMockRes();
      await loginHandler(createLoginReq('192.0.2.30', '999999'), lastRes);
      if (i < 4) {
        assert.equal(lastRes.statusCode, 401);
        assert.deepEqual(lastRes.body, { error: 'invalid' });
      }
    }
    assert.equal(lastRes.statusCode, 429);
    assert.equal(lastRes.body.error, 'locked');
    assert.equal(lastRes.body.retryAfter, 1800);

    const lockedRes = createMockRes();
    await loginHandler(createLoginReq('192.0.2.30', '135790'), lockedRes);
    assert.equal(lockedRes.statusCode, 429);
    assert.deepEqual(lockedRes.body, { error: 'locked', retryAfter: 1800 });
    assert.equal(lockedRes.headers['retry-after'], '1800');

    // A different IP is unaffected.
    const otherRes = createMockRes();
    await loginHandler(createLoginReq('192.0.2.31', '135790'), otherRes);
    assert.equal(otherRes.statusCode, 200);
  } finally {
    restoreEnv(saved);
  }
});

test('POST /api/logout clears the session cookie', async () => {
  let res = createMockRes();
  await logoutHandler({ method: 'POST', headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true });
  const setCookie = res.headers['set-cookie'];
  assert.match(setCookie, /^famcal_session=;/);
  assert.match(setCookie, /Max-Age=0/);
  assert.match(setCookie, /HttpOnly/);

  res = createMockRes();
  await logoutHandler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 405);
});

test('GET /api/events requires a valid session cookie', async () => {
  const saved = saveEnv();
  try {
    process.env.AUTH_SECRET = 'unit-test-secret';
    delete process.env.ICS_URL;
    delete process.env.ICS_URLS;

    let res = createMockRes();
    await eventsHandler({ method: 'GET', headers: {} }, res);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { error: 'unauthorized' });

    res = createMockRes();
    await eventsHandler(
      { method: 'GET', headers: { cookie: 'famcal_session=invalid.token' } },
      res,
    );
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { error: 'unauthorized' });

    const token = auth.signToken('unit-test-secret');
    res = createMockRes();
    await eventsHandler(
      { method: 'GET', headers: { cookie: `famcal_session=${token}` } },
      res,
    );
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { error: 'calendar_not_configured' });
  } finally {
    restoreEnv(saved);
  }
});
