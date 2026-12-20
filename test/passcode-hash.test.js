'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { hashPasscode, verifyPasscodeHash, getConfig } = require('../lib/config');
const auth = require('../lib/auth');
const loginHandler = require('../api/login');

const ENV_KEYS = ['PASSCODE', 'PASSCODE_HASH', 'AUTH_SECRET', 'ICS_URL', 'ICS_URLS'];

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

function createLoginReq(ip, code) {
  return {
    method: 'POST',
    headers: { 'x-forwarded-for': `${ip}, 10.0.0.1` },
    body: { code },
  };
}

test('hashPasscode/verifyPasscodeHash roundtrip', () => {
  const stored = hashPasscode('123456');
  assert.match(stored, /^scrypt\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(verifyPasscodeHash('123456', stored), true);

  // Fresh salts produce different hashes that both verify.
  const storedAgain = hashPasscode('123456');
  assert.notEqual(stored, storedAgain);
  assert.equal(verifyPasscodeHash('123456', storedAgain), true);
});

test('hashPasscode rejects non-6-digit input', () => {
  for (const bad of ['12345', '1234567', 'abcdef', '', null, undefined]) {
    assert.throws(() => hashPasscode(bad));
  }
});

test('verifyPasscodeHash rejects wrong passcodes and non-6-digit candidates', () => {
  const stored = hashPasscode('123456');
  assert.equal(verifyPasscodeHash('654321', stored), false);
  assert.equal(verifyPasscodeHash('12345', stored), false);
  assert.equal(verifyPasscodeHash('1234567', stored), false);
  assert.equal(verifyPasscodeHash('abcdef', stored), false);
  assert.equal(verifyPasscodeHash('', stored), false);
  assert.equal(verifyPasscodeHash(null, stored), false);
  assert.equal(verifyPasscodeHash(123456, stored), false);
});

test('verifyPasscodeHash fails closed on malformed stored hashes', () => {
  const stored = hashPasscode('123456');
  const [scheme, salt, hash] = stored.split('$');
  const malformed = [
    '',
    'not-a-hash',
    `bcrypt$${salt}$${hash}`,
    `scrypt$${salt}`,
    `scrypt$${salt}$${hash}$extra`,
    `scrypt$$${hash}`,
    `scrypt$${salt}$`,
    `scrypt$${salt}$!!!`,
    `scrypt$!!!$${hash}`,
    `scrypt$c2FsdA$${'A'.repeat(10)}`,
    `scrypt$c2FsdA$AAAA`,
    null,
    undefined,
    123,
    {},
  ];
  for (const value of malformed) {
    assert.equal(
      verifyPasscodeHash('123456', value),
      false,
      `expected fail closed for ${String(value)}`,
    );
  }
  // Sanity check that the original stored hash still verifies.
  assert.equal(verifyPasscodeHash('123456', stored), true);
});

test('getConfig reads PASSCODE_HASH into passcodeHash', () => {
  const stored = hashPasscode('123456');
  const config = getConfig({ PASSCODE: '123456', PASSCODE_HASH: stored });
  assert.equal(config.passcodeHash, stored);
  assert.equal(config.passcode, '123456');
  assert.equal(getConfig({}).passcodeHash, '');
});

test('POST /api/login works with PASSCODE_HASH and rejects wrong code', async () => {
  const saved = saveEnv();
  try {
    process.env.PASSCODE_HASH = hashPasscode('246810');
    process.env.AUTH_SECRET = 'unit-test-secret';
    delete process.env.PASSCODE;
    delete process.env.ICS_URL;
    delete process.env.ICS_URLS;

    let res = createMockRes();
    await loginHandler(createLoginReq('198.51.100.10', '246810'), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true });
    const setCookie = res.headers['set-cookie'];
    assert.ok(setCookie);
    const token = setCookie.match(/^famcal_session=([^;]+)/)[1];
    assert.ok(auth.verifyToken(token, 'unit-test-secret'));

    res = createMockRes();
    await loginHandler(createLoginReq('198.51.100.11', '000000'), res);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { error: 'invalid' });
    assert.equal(res.headers['set-cookie'], undefined);
  } finally {
    restoreEnv(saved);
  }
});

test('PASSCODE_HASH takes precedence over PASSCODE', async () => {
  const saved = saveEnv();
  try {
    process.env.PASSCODE = '111111';
    process.env.PASSCODE_HASH = hashPasscode('222222');
    process.env.AUTH_SECRET = 'unit-test-secret';
    delete process.env.ICS_URL;
    delete process.env.ICS_URLS;

    // Plaintext passcode must no longer work.
    let res = createMockRes();
    await loginHandler(createLoginReq('198.51.100.20', '111111'), res);
    assert.equal(res.statusCode, 401);

    res = createMockRes();
    await loginHandler(createLoginReq('198.51.100.21', '222222'), res);
    assert.equal(res.statusCode, 200);
  } finally {
    restoreEnv(saved);
  }
});

test('malformed PASSCODE_HASH fails closed and does not fall back to PASSCODE', async () => {
  const saved = saveEnv();
  try {
    process.env.PASSCODE = '111111';
    process.env.PASSCODE_HASH = 'not-a-valid-hash';
    process.env.AUTH_SECRET = 'unit-test-secret';
    delete process.env.ICS_URL;
    delete process.env.ICS_URLS;

    const res = createMockRes();
    await loginHandler(createLoginReq('198.51.100.30', '111111'), res);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { error: 'invalid' });
    assert.equal(res.body.code, undefined);
    assert.equal(res.body.hash, undefined);
  } finally {
    restoreEnv(saved);
  }
});

test('plaintext PASSCODE fallback still works when PASSCODE_HASH is unset', async () => {
  const saved = saveEnv();
  try {
    delete process.env.PASSCODE_HASH;
    process.env.PASSCODE = '333333';
    process.env.AUTH_SECRET = 'unit-test-secret';
    delete process.env.ICS_URL;
    delete process.env.ICS_URLS;

    const res = createMockRes();
    await loginHandler(createLoginReq('198.51.100.40', '333333'), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true });
  } finally {
    restoreEnv(saved);
  }
});
