'use strict';

const crypto = require('node:crypto');

const ENVELOPE_VERSION = 1;
const KDF_NAME = 'PBKDF2-SHA256';
const PBKDF2_ITERATIONS = 150000;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_ITERATIONS = 10_000_000;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function toBase64Url(value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return buffer.toString('base64url');
}

function fromBase64Url(value) {
  if (typeof value !== 'string' || !BASE64URL_RE.test(value)) {
    throw new Error('invalid base64url value');
  }
  const buffer = Buffer.from(value, 'base64url');
  // Reject non-canonical encodings (for example, padded or ignored trailing bits).
  if (buffer.toString('base64url') !== value) {
    throw new Error('invalid base64url value');
  }
  return buffer;
}

function assertToken(token) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('CAL_TOKEN is required');
  }
}

function deriveKey(token, salt, iterations = PBKDF2_ITERATIONS) {
  assertToken(token);
  if (!Buffer.isBuffer(salt) || salt.length === 0) {
    throw new Error('salt must be a non-empty Buffer');
  }
  if (!Number.isInteger(iterations) || iterations <= 0 || iterations > MAX_ITERATIONS) {
    throw new Error('invalid PBKDF2 iteration count');
  }
  return crypto.pbkdf2Sync(
    Buffer.from(token, 'utf8'),
    salt,
    iterations,
    KEY_BYTES,
    'sha256',
  );
}

/**
 * Encrypt a UTF-8 plaintext string with AES-256-GCM using a key derived from
 * CAL_TOKEN via PBKDF2-SHA256. Returns the v1 JSON envelope object.
 */
function encryptPayload(plaintext, token, options = {}) {
  assertToken(token);
  if (typeof plaintext !== 'string') {
    throw new Error('plaintext must be a string');
  }

  const iterations = options.iterations === undefined
    ? PBKDF2_ITERATIONS
    : options.iterations;
  const salt = options.salt === undefined
    ? crypto.randomBytes(SALT_BYTES)
    : Buffer.from(options.salt);
  const iv = options.iv === undefined
    ? crypto.randomBytes(IV_BYTES)
    : Buffer.from(options.iv);

  if (salt.length !== SALT_BYTES) {
    throw new Error(`salt must be ${SALT_BYTES} bytes`);
  }
  if (iv.length !== IV_BYTES) {
    throw new Error(`iv must be ${IV_BYTES} bytes`);
  }

  const key = deriveKey(token, salt, iterations);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  // The envelope stores ciphertext followed by the 16-byte authentication tag.
  const combined = Buffer.concat([ciphertext, tag]);

  return {
    v: ENVELOPE_VERSION,
    kdf: KDF_NAME,
    iterations,
    salt: toBase64Url(salt),
    iv: toBase64Url(iv),
    ct: toBase64Url(combined),
  };
}

/**
 * Decrypt a v1 envelope produced by encryptPayload. Throws on malformed input,
 * a wrong token, or authentication failure.
 */
function decryptPayload(envelope, token) {
  assertToken(token);
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('invalid encrypted payload');
  }
  if (envelope.v !== ENVELOPE_VERSION) {
    throw new Error('unsupported encrypted payload version');
  }
  if (envelope.kdf !== KDF_NAME) {
    throw new Error('unsupported encrypted payload KDF');
  }
  if (
    !Number.isInteger(envelope.iterations) ||
    envelope.iterations <= 0 ||
    envelope.iterations > MAX_ITERATIONS
  ) {
    throw new Error('invalid PBKDF2 iteration count');
  }

  const salt = fromBase64Url(envelope.salt);
  const iv = fromBase64Url(envelope.iv);
  const combined = fromBase64Url(envelope.ct);

  if (salt.length !== SALT_BYTES) {
    throw new Error(`invalid salt length`);
  }
  if (iv.length !== IV_BYTES) {
    throw new Error(`invalid iv length`);
  }
  if (combined.length < AUTH_TAG_BYTES) {
    throw new Error('invalid ciphertext');
  }

  const ciphertext = combined.subarray(0, combined.length - AUTH_TAG_BYTES);
  const tag = combined.subarray(combined.length - AUTH_TAG_BYTES);
  const key = deriveKey(token, salt, envelope.iterations);

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new Error('decryption failed');
  }
}

module.exports = {
  ENVELOPE_VERSION,
  KDF_NAME,
  PBKDF2_ITERATIONS,
  KEY_BYTES,
  SALT_BYTES,
  IV_BYTES,
  AUTH_TAG_BYTES,
  toBase64Url,
  fromBase64Url,
  deriveKey,
  encryptPayload,
  decryptPayload,
};
