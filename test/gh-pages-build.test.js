'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const {
  ENVELOPE_VERSION,
  KDF_NAME,
  PBKDF2_ITERATIONS,
  SALT_BYTES,
  IV_BYTES,
  AUTH_TAG_BYTES,
  toBase64Url,
  fromBase64Url,
  encryptPayload,
  decryptPayload,
} = require('../lib/static-crypto');

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'build-gh-pages.js');
const TOKEN = 'test-cal-token-0123456789abcdef0123456789abcdef';
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function decryptWithNodeCrypto(envelope, token) {
  const salt = Buffer.from(envelope.salt, 'base64url');
  const iv = Buffer.from(envelope.iv, 'base64url');
  const combined = Buffer.from(envelope.ct, 'base64url');
  const key = crypto.pbkdf2Sync(
    Buffer.from(token, 'utf8'),
    salt,
    150000,
    32,
    'sha256',
  );
  const ciphertext = combined.subarray(0, combined.length - 16);
  const tag = combined.subarray(combined.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString('utf8');
}

function formatIcsDate(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function makeIcsFixture(now) {
  const firstStart = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const firstEnd = new Date(firstStart.getTime() + 30 * 60 * 1000);
  const secondStart = new Date(now.getTime() + 48 * 60 * 60 * 1000);
  const secondEnd = new Date(secondStart.getTime() + 60 * 60 * 1000);
  const allDayStart = new Date(now.getTime() + 72 * 60 * 60 * 1000);
  const allDayEnd = new Date(allDayStart.getTime() + 24 * 60 * 60 * 1000);
  const fmtDay = (date) => date.toISOString().slice(0, 10).replace(/-/g, '');

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Family Calendar Static Build Test//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Family',
    'BEGIN:VEVENT',
    'UID:fixture-later@example.test',
    `DTSTAMP:${formatIcsDate(now)}`,
    `DTSTART:${formatIcsDate(secondStart)}`,
    `DTEND:${formatIcsDate(secondEnd)}`,
    'SUMMARY:Later Event',
    'LOCATION:Park',
    'DESCRIPTION:Second event in fixture',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:fixture-first@example.test',
    `DTSTAMP:${formatIcsDate(now)}`,
    `DTSTART:${formatIcsDate(firstStart)}`,
    `DTEND:${formatIcsDate(firstEnd)}`,
    'SUMMARY:First Event',
    'LOCATION:Kitchen',
    'DESCRIPTION:First event in fixture',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:fixture-allday@example.test',
    `DTSTAMP:${formatIcsDate(now)}`,
    `DTSTART;VALUE=DATE:${fmtDay(allDayStart)}`,
    `DTEND;VALUE=DATE:${fmtDay(allDayEnd)}`,
    'SUMMARY:All Day Event',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

function startFixtureServer(icsText) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/family.ics') {
        res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
        res.end(icsText);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, url: `http://127.0.0.1:${address.port}/family.ics` });
    });
  });
}

test('b64url helpers roundtrip and omit padding', () => {
  const bytes = Buffer.from([0xfb, 0xff, 0x00, 0x61, 0x62, 0x63]);
  const encoded = toBase64Url(bytes);
  assert.match(encoded, BASE64URL_RE);
  assert.equal(encoded.includes('='), false);
  assert.equal(encoded.includes('+'), false);
  assert.equal(encoded.includes('/'), false);
  assert.deepEqual(fromBase64Url(encoded), bytes);

  assert.equal(toBase64Url(Buffer.from('f')), 'Zg');
  assert.equal(toBase64Url(Buffer.from('fo')), 'Zm8');
  assert.equal(toBase64Url(Buffer.from('foo')), 'Zm9v');

  assert.throws(() => fromBase64Url('Zg=='));
  assert.throws(() => fromBase64Url('not+base64/url'));
  assert.throws(() => fromBase64Url(''));
});

test('encryptPayload output matches PBKDF2-SHA256/AES-256-GCM envelope contract', () => {
  const plaintext = JSON.stringify({
    updated_at: '2026-12-20T00:00:00.000Z',
    events: [{ id: '1', title: 'Test' }],
  });

  const envelope = encryptPayload(plaintext, TOKEN);
  assert.equal(envelope.v, ENVELOPE_VERSION);
  assert.equal(envelope.v, 1);
  assert.equal(envelope.kdf, KDF_NAME);
  assert.equal(envelope.kdf, 'PBKDF2-SHA256');
  assert.equal(envelope.iterations, PBKDF2_ITERATIONS);
  assert.equal(envelope.iterations, 150000);
  assert.deepEqual(
    Object.keys(envelope).sort(),
    ['ct', 'iterations', 'iv', 'kdf', 'salt', 'v'],
  );

  for (const field of ['salt', 'iv', 'ct']) {
    assert.equal(typeof envelope[field], 'string');
    assert.match(envelope[field], BASE64URL_RE, `${field} must be unpadded base64url`);
    assert.equal(envelope[field].includes('='), false);
  }

  const salt = Buffer.from(envelope.salt, 'base64url');
  const iv = Buffer.from(envelope.iv, 'base64url');
  const combined = Buffer.from(envelope.ct, 'base64url');
  assert.equal(salt.length, SALT_BYTES);
  assert.equal(salt.length, 16);
  assert.equal(iv.length, IV_BYTES);
  assert.equal(iv.length, 12);
  assert.ok(combined.length > AUTH_TAG_BYTES);

  // Independent decryption using raw node:crypto with the documented params.
  const nodePlaintext = decryptWithNodeCrypto(envelope, TOKEN);
  assert.equal(nodePlaintext, plaintext);

  // Helper roundtrip.
  assert.equal(decryptPayload(envelope, TOKEN), plaintext);
});

test('decryptPayload rejects wrong token, tampering, and malformed envelopes', () => {
  const envelope = encryptPayload('{"events":[]}', TOKEN);
  assert.equal(decryptPayload(envelope, TOKEN), '{"events":[]}');

  assert.throws(() => decryptPayload(envelope, `${TOKEN}-wrong`), /decryption failed/);

  const flipFirst = (value) => (value[0] === 'A' ? 'B' : 'A') + value.slice(1);
  assert.throws(
    () => decryptPayload({ ...envelope, ct: flipFirst(envelope.ct) }, TOKEN),
    /decryption failed/,
  );
  assert.throws(
    () => decryptPayload({ ...envelope, iv: flipFirst(envelope.iv) }, TOKEN),
    /decryption failed/,
  );

  assert.throws(() => decryptPayload({ ...envelope, v: 2 }, TOKEN), /version/);
  assert.throws(() => decryptPayload({ ...envelope, kdf: 'scrypt' }, TOKEN), /KDF/);
  assert.throws(() => decryptPayload({ ...envelope, salt: `${envelope.salt}=` }, TOKEN), /base64url/);
  assert.throws(() => decryptPayload({ ...envelope, iterations: 0 }, TOKEN), /iteration/);
  assert.throws(() => decryptPayload({ ...envelope, ct: 'AAAA' }, TOKEN), /ciphertext/);
  assert.throws(() => decryptPayload(null, TOKEN), /encrypted payload/);
  assert.throws(() => decryptPayload(envelope, ''), /CAL_TOKEN/);
});

test('build script copies gh-pages files, sorts events, and writes decryptable payload', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pages-build-test-'));
  const sourceDir = path.join(tempRoot, 'gh-pages');
  const outDir = path.join(tempRoot, 'dist');
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'index.html'), '<!doctype html><title>Test</title>\n');
  fs.writeFileSync(path.join(sourceDir, 'style.css'), 'body { color: black; }\n');
  fs.writeFileSync(path.join(sourceDir, 'app.js'), 'console.log("fixture");\n');

  const now = new Date();
  const icsText = makeIcsFixture(now);
  const { server, url } = await startFixtureServer(icsText);

  t.after(() => {
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const env = {
    ...process.env,
    ICS_URL: url,
    CAL_TOKEN: TOKEN,
    GH_PAGES_DIR: sourceDir,
    DIST_DIR: outDir,
  };
  delete env.ICS_URLS;

  const { stdout, stderr } = await execFileAsync(process.execPath, [SCRIPT], {
    env,
    timeout: 30000,
  });

  assert.equal(stderr, '');
  assert.match(stdout, /3 event\(s\)/);
  assert.ok(stdout.includes(outDir));
  assert.ok(!stdout.includes(TOKEN));
  assert.ok(!stdout.includes(url));
  assert.ok(!stderr.includes(TOKEN));
  assert.ok(!stderr.includes(url));

  for (const name of ['index.html', 'style.css', 'app.js']) {
    assert.equal(
      fs.readFileSync(path.join(outDir, name), 'utf8'),
      fs.readFileSync(path.join(sourceDir, name), 'utf8'),
    );
  }

  const encryptedPath = path.join(outDir, 'data.enc.json');
  const encryptedText = fs.readFileSync(encryptedPath, 'utf8');
  assert.ok(encryptedText.length > 0);
  assert.ok(stdout.includes(String(Buffer.byteLength(encryptedText, 'utf8'))));

  const envelope = JSON.parse(encryptedText);
  assert.equal(envelope.v, 1);
  assert.equal(envelope.kdf, 'PBKDF2-SHA256');
  assert.equal(envelope.iterations, 150000);
  assert.match(envelope.salt, BASE64URL_RE);
  assert.match(envelope.iv, BASE64URL_RE);
  assert.match(envelope.ct, BASE64URL_RE);

  const plaintext = decryptPayload(envelope, TOKEN);
  assert.equal(decryptWithNodeCrypto(envelope, TOKEN), plaintext);

  const payload = JSON.parse(plaintext);
  assert.deepEqual(Object.keys(payload).sort(), ['events', 'updated_at']);
  assert.ok(!Number.isNaN(Date.parse(payload.updated_at)));
  assert.equal(payload.events.length, 3);

  const sortedStarts = payload.events.map((event) => Date.parse(event.start));
  assert.deepEqual(sortedStarts, [...sortedStarts].sort((a, b) => a - b));

  for (const event of payload.events) {
    assert.deepEqual(
      Object.keys(event).sort(),
      ['allDay', 'calendar', 'description', 'end', 'id', 'location', 'start', 'title'],
    );
    for (const field of ['id', 'title', 'start', 'end', 'location', 'description', 'calendar']) {
      assert.equal(typeof event[field], 'string');
    }
    assert.equal(typeof event.allDay, 'boolean');
  }

  const first = payload.events.find((event) => event.id === 'fixture-first@example.test');
  const later = payload.events.find((event) => event.id === 'fixture-later@example.test');
  const allDay = payload.events.find((event) => event.id === 'fixture-allday@example.test');
  assert.equal(first.title, 'First Event');
  assert.equal(first.location, 'Kitchen');
  assert.equal(first.description, 'First event in fixture');
  assert.equal(first.allDay, false);
  assert.equal(later.title, 'Later Event');
  assert.ok(Date.parse(first.start) < Date.parse(later.start));
  assert.equal(allDay.allDay, true);
  assert.match(allDay.start, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(allDay.end, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(payload.events.every((event) => event.calendar === 'Family'));
  assert.ok(!plaintext.includes(url));
});

test('build script fails clearly when required env or gh-pages directory is missing', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pages-build-errors-'));
  const sourceDir = path.join(tempRoot, 'gh-pages');
  const outDir = path.join(tempRoot, 'dist');
  fs.mkdirSync(sourceDir, { recursive: true });
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const baseEnv = {
    ...process.env,
    GH_PAGES_DIR: sourceDir,
    DIST_DIR: outDir,
  };
  delete baseEnv.ICS_URL;
  delete baseEnv.ICS_URLS;

  await assert.rejects(
    execFileAsync(process.execPath, [SCRIPT], {
      env: { ...baseEnv, CAL_TOKEN: TOKEN },
      timeout: 30000,
    }),
    (error) => {
      assert.notEqual(error.code, 0);
      assert.match(error.stderr, /ICS_URL \(or ICS_URLS\) is required/);
      assert.ok(!error.stderr.includes(TOKEN));
      return true;
    },
  );

  await assert.rejects(
    execFileAsync(process.execPath, [SCRIPT], {
      env: { ...baseEnv, ICS_URL: 'http://127.0.0.1:1/family.ics', CAL_TOKEN: '' },
      timeout: 30000,
    }),
    (error) => {
      assert.notEqual(error.code, 0);
      assert.match(error.stderr, /CAL_TOKEN is required/);
      assert.ok(!error.stderr.includes('127.0.0.1'));
      return true;
    },
  );

  await assert.rejects(
    execFileAsync(process.execPath, [SCRIPT], {
      env: {
        ...baseEnv,
        ICS_URL: 'http://127.0.0.1:1/family.ics',
        CAL_TOKEN: TOKEN,
        GH_PAGES_DIR: path.join(tempRoot, 'missing-gh-pages'),
      },
      timeout: 30000,
    }),
    (error) => {
      assert.notEqual(error.code, 0);
      assert.match(error.stderr, /gh-pages\/ directory is missing/);
      assert.match(error.stderr, /index\.html, style\.css, and app\.js/);
      assert.ok(!error.stderr.includes(TOKEN));
      assert.ok(!error.stderr.includes('127.0.0.1'));
      return true;
    },
  );
});
