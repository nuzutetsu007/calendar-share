'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  deriveIcsEncKey,
  encryptIcsUrl,
  decryptIcsUrl,
  getConfig,
  getIcsUrls,
} = require('../lib/config');

const SECRET = 'test-auth-secret-for-encryption-0123456789';
const URL_A = 'https://calendar.google.com/calendar/ical/family/private-abc/basic.ics';
const URL_B = 'https://calendar.google.com/calendar/ical/work/private-def/basic.ics';

test('deriveIcsEncKey returns a 32-byte key and rejects empty secrets', () => {
  const key = deriveIcsEncKey(SECRET);
  assert.ok(Buffer.isBuffer(key));
  assert.equal(key.length, 32);
  assert.deepEqual(deriveIcsEncKey(SECRET), key);
  assert.notDeepEqual(deriveIcsEncKey(`${SECRET}-other`), key);
  assert.equal(deriveIcsEncKey(''), null);
});

test('encrypt/decrypt roundtrip returns the original ICS URL', () => {
  const encrypted = encryptIcsUrl(URL_A, SECRET);
  assert.match(encrypted, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(decryptIcsUrl(encrypted, SECRET), URL_A);

  const config = getConfig({ AUTH_SECRET: SECRET, ICS_URL_ENC: encrypted });
  assert.deepEqual(config.icsUrls, [URL_A]);
  assert.deepEqual(getIcsUrls({ AUTH_SECRET: SECRET, ICS_URL_ENC: encrypted }), [URL_A]);
  assert.equal(JSON.stringify(config).includes(encrypted), false);
});

test('wrong AUTH_SECRET fails closed', () => {
  const encrypted = encryptIcsUrl(URL_A, SECRET);
  assert.equal(decryptIcsUrl(encrypted, `${SECRET}-wrong`), null);

  const config = getConfig({
    AUTH_SECRET: `${SECRET}-wrong`,
    ICS_URL: URL_B,
    ICS_URL_ENC: encrypted,
  });
  assert.deepEqual(config.icsUrls, []);
  assert.deepEqual(getIcsUrls({ AUTH_SECRET: `${SECRET}-wrong`, ICS_URL_ENC: encrypted }), []);
});

test('missing AUTH_SECRET with ICS_URL_ENC fails closed', () => {
  const encrypted = encryptIcsUrl(URL_A, SECRET);
  const config = getConfig({ ICS_URL: URL_B, ICS_URL_ENC: encrypted });
  assert.deepEqual(config.icsUrls, []);
});

test('comma-separated encrypted URLs parse', () => {
  const encrypted = encryptIcsUrl(`${URL_A}, ${URL_B}`, SECRET);
  const config = getConfig({ AUTH_SECRET: SECRET, ICS_URL_ENC: encrypted });
  assert.deepEqual(config.icsUrls, [URL_A, URL_B]);

  // Newlines/whitespace around entries are tolerated and duplicates removed.
  const encryptedDup = encryptIcsUrl(`${URL_A}\n,${URL_B},${URL_A}`, SECRET);
  assert.deepEqual(
    getIcsUrls({ AUTH_SECRET: SECRET, ICS_URL_ENC: encryptedDup }),
    [URL_A, URL_B],
  );
});

test('malformed format fails closed', () => {
  const encrypted = encryptIcsUrl(URL_A, SECRET);
  const [version, iv, tag, ct] = encrypted.split('.');
  const malformed = [
    'not-a-valid-token',
    `v2.${iv}.${tag}.${ct}`,
    `v1.${iv}.${tag}`,
    `v1.${iv}.${tag}.${ct}.extra`,
    `v1..${tag}.${ct}`,
    `v1.${iv}.${tag}.!!!`,
    'v1.a.b.c',
    '',
  ];

  for (const value of malformed) {
    assert.equal(decryptIcsUrl(value, SECRET), null, `expected null for ${value}`);
    const config = getConfig({ AUTH_SECRET: SECRET, ICS_URL: URL_B, ICS_URL_ENC: value });
    if (value === '') {
      // Empty ICS_URL_ENC is treated as unset; plaintext config still works.
      assert.deepEqual(config.icsUrls, [URL_B]);
    } else {
      assert.deepEqual(config.icsUrls, [], `expected fail closed for ${value}`);
    }
  }
});

test('tampered ciphertext or tag fails closed', () => {
  const encrypted = encryptIcsUrl(URL_A, SECRET);
  const [version, iv, tag, ct] = encrypted.split('.');
  const flip = (value) => {
    const first = value[0] === 'A' ? 'B' : 'A';
    return first + value.slice(1);
  };
  assert.equal(decryptIcsUrl([version, iv, flip(tag), ct].join('.'), SECRET), null);
  assert.equal(decryptIcsUrl([version, iv, tag, flip(ct)].join('.'), SECRET), null);
});

test('plaintext ICS_URL and ICS_URLS behavior is unchanged without ICS_URL_ENC', () => {
  const config = getConfig({
    AUTH_SECRET: SECRET,
    ICS_URL: URL_A,
    ICS_URLS: `${URL_A}, ${URL_B}`,
  });
  assert.deepEqual(config.icsUrls, [URL_A, URL_B]);
  assert.deepEqual(getConfig({}).icsUrls, []);
});
