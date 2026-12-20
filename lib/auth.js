'use strict';

const crypto = require('node:crypto');
const { isValidPasscode, hashPasscode, verifyPasscodeHash } = require('./config');

const COOKIE_NAME = 'famcal_session';
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 7 days

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

/**
 * Timing-safe passcode check. Hashing first keeps the comparison safe even
 * when the candidate has a different length than the configured passcode.
 */
function verifyPasscode(candidate, expected) {
  if (!isValidPasscode(expected)) return false;
  const candidateDigest = sha256(typeof candidate === 'string' ? candidate : '');
  const expectedDigest = sha256(expected);
  const equal = crypto.timingSafeEqual(candidateDigest, expectedDigest);
  return equal && typeof candidate === 'string' && isValidPasscode(candidate);
}

/**
 * Verify a login candidate against configured credentials.
 * PASSCODE_HASH takes precedence over plaintext PASSCODE. A malformed hash
 * fails closed (returns false) rather than falling back to PASSCODE.
 */
function verifyConfiguredPasscode(candidate, env = process.env) {
  const hash = typeof env.PASSCODE_HASH === 'string' ? env.PASSCODE_HASH : '';
  if (hash.length > 0) return verifyPasscodeHash(candidate, hash);
  return verifyPasscode(candidate, env.PASSCODE);
}

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

/**
 * Sign a session token carrying {iat, exp} (Unix seconds).
 */
function signToken(secret, nowMs = Date.now()) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('AUTH_SECRET is not configured');
  }
  const iat = Math.floor(nowMs / 1000);
  const payload = { iat, exp: iat + SESSION_MAX_AGE_SECONDS };
  const encodedPayload = base64url(JSON.stringify(payload));
  const signature = crypto
    .createHmac('sha256', secret)
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${signature}`;
}

/**
 * Verify a session token. Returns the payload or null.
 */
function verifyToken(token, secret, nowMs = Date.now()) {
  if (typeof token !== 'string' || typeof secret !== 'string' || secret.length === 0) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, providedSignature] = parts;
  if (!encodedPayload || !providedSignature) return null;

  let expectedSignature;
  try {
    expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(encodedPayload)
      .digest('base64url');
  } catch {
    return null;
  }

  const providedBuffer = Buffer.from(providedSignature, 'utf8');
  const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
  if (providedBuffer.length !== expectedBuffer.length) return null;
  if (!crypto.timingSafeEqual(providedBuffer, expectedBuffer)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  if (!Number.isFinite(payload.iat) || !Number.isFinite(payload.exp)) return null;
  const nowSeconds = Math.floor(nowMs / 1000);
  if (payload.exp <= nowSeconds) return null;
  if (payload.iat > nowSeconds + 60) return null;
  return { iat: payload.iat, exp: payload.exp };
}

function createSessionCookie(token) {
  return `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
}

function clearSessionCookie() {
  return `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

function parseCookies(header) {
  const cookies = {};
  if (typeof header !== 'string' || header.length === 0) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    let value = part.slice(index + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

function getSessionFromRequest(req, env = process.env) {
  const secret = env.AUTH_SECRET;
  if (typeof secret !== 'string' || secret.length === 0) return null;
  const header = req && req.headers ? req.headers.cookie : '';
  const cookies = parseCookies(header);
  const token = cookies[COOKIE_NAME];
  if (!token) return null;
  return verifyToken(token, secret);
}

module.exports = {
  COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
  verifyPasscode,
  verifyConfiguredPasscode,
  hashPasscode,
  verifyPasscodeHash,
  signToken,
  verifyToken,
  createSessionCookie,
  clearSessionCookie,
  parseCookies,
  getSessionFromRequest,
};
