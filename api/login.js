'use strict';

const {
  verifyConfiguredPasscode,
  signToken,
  createSessionCookie,
} = require('../lib/auth');
const { isValidPasscode } = require('../lib/config');
const { getRateLimiter } = require('../lib/rate-limit');

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  for (const [key, value] of Object.entries(extraHeaders)) {
    res.setHeader(key, value);
  }
  res.end(payload);
}

function getClientIp(req) {
  const forwarded = req && req.headers ? req.headers['x-forwarded-for'] : '';
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (typeof raw === 'string' && raw.length > 0) {
    const first = raw.split(',')[0].trim();
    if (first) return first;
  }
  if (req && req.socket && req.socket.remoteAddress) return req.socket.remoteAddress;
  if (req && req.connection && req.connection.remoteAddress) return req.connection.remoteAddress;
  return 'unknown';
}

async function readJsonBody(req) {
  if (req && req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
    try {
      const text = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  }
  if (!req || typeof req.on !== 'function') return null;
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        finish(text ? JSON.parse(text) : null);
      } catch {
        finish(null);
      }
    });
    req.on('error', () => finish(null));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function failureDelayMs() {
  return 300 + Math.floor(Math.random() * 201);
}

async function handler(req, res) {
  if (!req || req.method !== 'POST') {
    return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
  }

  const env = process.env;
  const hasPasscodeHash = typeof env.PASSCODE_HASH === 'string' && env.PASSCODE_HASH.length > 0;
  if (
    (!hasPasscodeHash && !isValidPasscode(env.PASSCODE)) ||
    typeof env.AUTH_SECRET !== 'string' ||
    env.AUTH_SECRET.length === 0
  ) {
    return sendJson(res, 500, { error: 'not_configured' });
  }

  const ip = getClientIp(req);
  const limiter = getRateLimiter();

  try {
    const lock = await limiter.checkLock(ip);
    if (lock.locked) {
      return sendJson(
        res,
        429,
        { error: 'locked', retryAfter: lock.retryAfter },
        { 'Retry-After': String(lock.retryAfter) },
      );
    }

    const cap = await limiter.checkSuccess(ip);
    if (cap.limited) {
      return sendJson(
        res,
        429,
        { error: 'locked', retryAfter: cap.retryAfter },
        { 'Retry-After': String(cap.retryAfter) },
      );
    }

    const body = await readJsonBody(req);
    const code = body && typeof body.code === 'string' ? body.code : '';

    if (verifyConfiguredPasscode(code, env)) {
      const success = await limiter.recordSuccess(ip);
      if (success.limited) {
        return sendJson(
          res,
          429,
          { error: 'locked', retryAfter: success.retryAfter },
          { 'Retry-After': String(success.retryAfter) },
        );
      }
      const token = signToken(env.AUTH_SECRET);
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': createSessionCookie(token) },
      );
    }

    await sleep(failureDelayMs());
    const failure = await limiter.recordFailure(ip);
    if (failure.locked) {
      return sendJson(
        res,
        429,
        { error: 'locked', retryAfter: failure.retryAfter },
        { 'Retry-After': String(failure.retryAfter) },
      );
    }
    return sendJson(res, 401, { error: 'invalid' });
  } catch {
    return sendJson(res, 500, { error: 'internal_error' });
  }
}

module.exports = handler;
module.exports.handler = handler;
module.exports.getClientIp = getClientIp;
module.exports.readJsonBody = readJsonBody;
