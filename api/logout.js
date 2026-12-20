'use strict';

const { clearSessionCookie } = require('../lib/auth');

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

async function handler(req, res) {
  if (!req || req.method !== 'POST') {
    return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
  }
  return sendJson(
    res,
    200,
    { ok: true },
    { 'Set-Cookie': clearSessionCookie() },
  );
}

module.exports = handler;
module.exports.handler = handler;
