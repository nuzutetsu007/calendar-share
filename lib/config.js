'use strict';

const crypto = require('node:crypto');

const PASSCODE_RE = /^\d{6}$/;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const PASSCODE_HASH_SCHEME = 'scrypt';
const ICS_URL_ENC_VERSION = 'v1';
const ICS_URL_ENC_KEY_SALT = Buffer.from('calendar-share:ics-url-enc:v1:salt', 'utf8');
const ICS_URL_ENC_KEY_INFO = Buffer.from('calendar-share:ics-url-enc:v1', 'utf8');
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Derive the 32-byte AES-256-GCM key for encrypted ICS URLs from AUTH_SECRET.
 */
function deriveIcsEncKey(authSecret) {
  if (typeof authSecret !== 'string' || authSecret.length === 0) return null;
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(authSecret, 'utf8'), ICS_URL_ENC_KEY_SALT, ICS_URL_ENC_KEY_INFO, 32),
  );
}

/**
 * Encrypt an ICS URL plaintext string into v1.<iv>.<tag>.<ciphertext> (base64url).
 */
function encryptIcsUrl(plaintext, authSecret) {
  const key = deriveIcsEncKey(authSecret);
  if (!key) throw new Error('AUTH_SECRET is required');
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new Error('plaintext is required');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    ICS_URL_ENC_VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

/**
 * Decrypt a v1 encrypted ICS URL value. Returns null on any error (fail closed).
 */
function decryptIcsUrl(encrypted, authSecret) {
  const key = deriveIcsEncKey(authSecret);
  if (!key || typeof encrypted !== 'string') return null;
  const parts = encrypted.split('.');
  if (parts.length !== 4) return null;
  const [version, ivB64, tagB64, ctB64] = parts;
  if (version !== ICS_URL_ENC_VERSION) return null;
  if (![ivB64, tagB64, ctB64].every((part) => BASE64URL_RE.test(part))) return null;
  try {
    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const ciphertext = Buffer.from(ctB64, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return plaintext.toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Hash a 6-digit passcode with scrypt.
 * Format: scrypt$<salt_base64url>$<hash_base64url>
 */
function hashPasscode(code) {
  if (!isValidPasscode(code)) {
    throw new Error('Passcode must be exactly 6 digits');
  }
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(code, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `${PASSCODE_HASH_SCHEME}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

/**
 * Verify a candidate 6-digit passcode against a stored scrypt hash.
 * Returns false for any malformed input or hash (fail closed).
 */
function verifyPasscodeHash(code, stored) {
  if (!isValidPasscode(code)) return false;
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3) return false;
  const [scheme, saltB64, hashB64] = parts;
  if (scheme !== PASSCODE_HASH_SCHEME) return false;
  if (!BASE64URL_RE.test(saltB64) || !BASE64URL_RE.test(hashB64)) return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(saltB64, 'base64url');
    expected = Buffer.from(hashB64, 'base64url');
  } catch {
    return false;
  }
  if (salt.length === 0 || expected.length !== SCRYPT_KEYLEN) return false;
  try {
    const actual = crypto.scryptSync(code, salt, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    });
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * Read and normalize configuration from environment variables.
 * Never includes secrets in error messages or return values beyond the
 * fields needed by the handlers.
 */
function getConfig(env = process.env) {
  const authSecret = typeof env.AUTH_SECRET === 'string' ? env.AUTH_SECRET : '';
  const rawUrls = [env.ICS_URL, env.ICS_URLS]
    .filter((value) => typeof value === 'string' && value.length > 0)
    .join(',');

  const encValue = typeof env.ICS_URL_ENC === 'string' && env.ICS_URL_ENC.length > 0
    ? env.ICS_URL_ENC
    : '';

  let decryptedUrls = '';
  let encryptedConfigFailed = false;
  if (encValue) {
    const plaintext = decryptIcsUrl(encValue, authSecret);
    if (plaintext === null) {
      // Fail closed: never expose ciphertext or partially decrypted data.
      encryptedConfigFailed = true;
    } else {
      decryptedUrls = plaintext;
    }
  }

  const icsUrls = [];
  if (!encryptedConfigFailed) {
    const seen = new Set();
    for (const part of `${rawUrls},${decryptedUrls}`.split(',')) {
      const url = part.trim();
      if (url && !seen.has(url)) {
        seen.add(url);
        icsUrls.push(url);
      }
    }
  }

  return {
    passcode: typeof env.PASSCODE === 'string' ? env.PASSCODE : '',
    passcodeHash: typeof env.PASSCODE_HASH === 'string' ? env.PASSCODE_HASH : '',
    authSecret,
    icsUrls,
    upstashUrl: typeof env.UPSTASH_REDIS_REST_URL === 'string' ? env.UPSTASH_REDIS_REST_URL : '',
    upstashToken: typeof env.UPSTASH_REDIS_REST_TOKEN === 'string' ? env.UPSTASH_REDIS_REST_TOKEN : '',
  };
}

function isValidPasscode(passcode) {
  return typeof passcode === 'string' && PASSCODE_RE.test(passcode);
}

function getIcsUrls(env = process.env) {
  return getConfig(env).icsUrls;
}

module.exports = {
  PASSCODE_RE,
  hashPasscode,
  verifyPasscodeHash,
  deriveIcsEncKey,
  encryptIcsUrl,
  decryptIcsUrl,
  getConfig,
  isValidPasscode,
  getIcsUrls,
};
