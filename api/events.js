'use strict';

const { getSessionFromRequest } = require('../lib/auth');
const { getIcsUrls } = require('../lib/config');
const { expandICS } = require('../lib/ics');

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [key, value] of Object.entries(extraHeaders)) {
    res.setHeader(key, value);
  }
  res.end(payload);
}

async function fetchCalendar(url, index) {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.1',
      'User-Agent': 'family-calendar-api/1.0',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new Error('calendar fetch failed');
  }
  const text = await response.text();
  return expandICS(text, {
    now: new Date(),
    calendar: `calendar-${index + 1}`,
  });
}

function sortEvents(events) {
  return events.sort((a, b) => {
    const aStart = Date.parse(a.start);
    const bStart = Date.parse(b.start);
    if (aStart !== bStart) return aStart - bStart;
    const titleCompare = String(a.title).localeCompare(String(b.title));
    if (titleCompare !== 0) return titleCompare;
    return String(a.id).localeCompare(String(b.id));
  });
}

async function handler(req, res) {
  if (!req || req.method !== 'GET') {
    return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET', 'Cache-Control': 'no-store' });
  }

  const env = process.env;
  const session = getSessionFromRequest(req, env);
  if (!session) {
    return sendJson(res, 401, { error: 'unauthorized' }, { 'Cache-Control': 'no-store' });
  }

  const urls = getIcsUrls(env);
  if (urls.length === 0) {
    return sendJson(res, 500, { error: 'calendar_not_configured' }, { 'Cache-Control': 'no-store' });
  }

  const results = await Promise.allSettled(
    urls.map((url, index) => fetchCalendar(url, index)),
  );

  const events = [];
  let successCount = 0;
  for (const result of results) {
    if (result.status === 'fulfilled') {
      successCount += 1;
      events.push(...result.value);
    }
  }

  if (successCount === 0) {
    return sendJson(res, 502, { error: 'calendar_unavailable' }, { 'Cache-Control': 'no-store' });
  }

  sortEvents(events);
  return sendJson(
    res,
    200,
    { events },
    { 'Cache-Control': 'private, max-age=60' },
  );
}

module.exports = handler;
module.exports.handler = handler;
module.exports.sortEvents = sortEvents;
