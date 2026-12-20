'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const { expandICS } = require('../lib/ics');
const { signToken } = require('../lib/auth');
const eventsHandler = require('../api/events');

const FIXTURE = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'sample.ics'),
  'utf8',
);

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

test('expandICS parses fixture fields, all-day events, TZIDs, and RRULE', () => {
  const now = new Date('2026-01-15T12:00:00Z');
  const events = expandICS(FIXTURE, { now });

  assert.equal(events.length, 7);
  assert.ok(events.every((event) => event.calendar === 'Family'));
  assert.ok(events.every((event) => !JSON.stringify(event).includes('http')));

  const standup = events.find((event) => event.title === 'Morning Standup');
  assert.ok(standup);
  assert.equal(standup.start, '2026-01-15T09:00:00.000Z');
  assert.equal(standup.end, '2026-01-15T09:30:00.000Z');
  assert.equal(standup.allDay, false);
  assert.equal(standup.location, 'Kitchen');
  assert.equal(standup.description, 'Daily check-in');
  assert.equal(standup.id, 'standup@example.test');
  assert.deepEqual(
    Object.keys(standup).sort(),
    ['allDay', 'calendar', 'description', 'end', 'id', 'location', 'start', 'title'],
  );

  const dinner = events.find((event) => event.title === 'NY Dinner');
  assert.ok(dinner);
  // 18:00 EST (UTC-5) on 2026-01-16.
  assert.equal(dinner.start, '2026-01-16T23:00:00.000Z');
  assert.equal(dinner.end, '2026-01-17T01:00:00.000Z');
  assert.equal(dinner.allDay, false);

  const birthday = events.find((event) => event.title === 'Grandma Birthday');
  assert.ok(birthday);
  assert.equal(birthday.allDay, true);
  assert.equal(birthday.start, '2026-01-20');
  assert.equal(birthday.end, '2026-01-21');

  const weekly = events.filter((event) => event.title === 'Weekly Call');
  assert.equal(weekly.length, 4);
  assert.deepEqual(
    weekly.map((event) => event.start),
    [
      // 08:00 JST (UTC+9) on Thursdays.
      '2026-01-14T23:00:00.000Z',
      '2026-01-21T23:00:00.000Z',
      '2026-01-28T23:00:00.000Z',
      '2026-02-04T23:00:00.000Z',
    ],
  );
  assert.ok(weekly.every((event) => event.allDay === false));
  assert.equal(new Set(weekly.map((event) => event.id)).size, 4);

  assert.equal(events.find((event) => event.title === 'Old Event'), undefined);

  const startTimes = events.map((event) => Date.parse(event.start));
  assert.deepEqual(startTimes, [...startTimes].sort((a, b) => a - b));
  assert.equal(new Set(events.map((event) => event.id)).size, events.length);
});

test('expandICS filters recurring occurrences to the -30d..+180d window', () => {
  const events = expandICS(FIXTURE, { now: new Date('2026-03-15T00:00:00Z') });
  assert.equal(events.length, 0);

  // Window starts 2026-01-31T00:00Z; only the 2026-02-04T23:00Z occurrence remains.
  const late = expandICS(FIXTURE, { now: new Date('2026-03-02T00:00:00Z') });
  const weekly = late.filter((event) => event.title === 'Weekly Call');
  assert.equal(weekly.length, 1);
  assert.equal(weekly[0].start, '2026-02-04T23:00:00.000Z');
});

test('expandICS handles DST transitions for TZID recurrences', () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:dst-event',
    'DTSTART;TZID=America/New_York:20260301T090000',
    'DTEND;TZID=America/New_York:20260301T100000',
    'RRULE:FREQ=WEEKLY;COUNT=2',
    'SUMMARY:DST Call',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const events = expandICS(ics, {
    now: new Date('2026-03-02T12:00:00Z'),
    calendar: 'Test',
  });
  assert.equal(events.length, 2);
  // 09:00 EST before DST starts = 14:00Z; 09:00 EDT after 2026-03-08 = 13:00Z.
  assert.equal(events[0].start, '2026-03-01T14:00:00.000Z');
  assert.equal(events[1].start, '2026-03-08T13:00:00.000Z');
  assert.equal(events[0].calendar, 'Test');
  assert.equal(events[0].allDay, false);
});

test('expandICS defaults all-day event without DTEND to one day', () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:no-end',
    'DTSTART;VALUE=DATE:20260120',
    'SUMMARY:One Day',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const events = expandICS(ics, { now: new Date('2026-01-15T12:00:00Z') });
  assert.equal(events.length, 1);
  assert.equal(events[0].allDay, true);
  assert.equal(events[0].start, '2026-01-20');
  assert.equal(events[0].end, '2026-01-21');
  assert.equal(events[0].calendar, 'calendar');
});

test('GET /api/events fetches ICS_URL, returns sorted events, and never exposes URL', async () => {
  const eventDate = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const y = eventDate.getUTCFullYear();
  const m = String(eventDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(eventDate.getUTCDate()).padStart(2, '0');
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Integration//EN',
    'X-WR-CALNAME:Integration Family',
    'BEGIN:VEVENT',
    'UID:integration-1',
    `DTSTART:${y}${m}${d}T100000Z`,
    `DTEND:${y}${m}${d}T110000Z`,
    'SUMMARY:Integration Event',
    'LOCATION:Home',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const server = http.createServer((req, res) => {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.end(ics);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const saved = {
    AUTH_SECRET: process.env.AUTH_SECRET,
    ICS_URL: process.env.ICS_URL,
    ICS_URLS: process.env.ICS_URLS,
  };
  try {
    process.env.AUTH_SECRET = 'integration-secret';
    process.env.ICS_URL = `http://127.0.0.1:${port}/private-feed.ics`;
    delete process.env.ICS_URLS;

    const token = signToken('integration-secret');
    const res = createMockRes();
    await eventsHandler(
      {
        method: 'GET',
        headers: { cookie: `famcal_session=${token}` },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'private, max-age=60');
    assert.equal(res.body.events.length, 1);
    const event = res.body.events[0];
    assert.equal(event.id, 'integration-1');
    assert.equal(event.title, 'Integration Event');
    assert.equal(event.calendar, 'Integration Family');
    assert.equal(event.location, 'Home');
    assert.equal(event.allDay, false);
    assert.equal(JSON.stringify(res.body).includes(`127.0.0.1:${port}`), false);
    assert.equal(JSON.stringify(res.body).includes('private-feed.ics'), false);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /api/events supports comma-separated ICS_URLS and ignores failed feeds', async () => {
  const eventDate = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  const y = eventDate.getUTCFullYear();
  const m = String(eventDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(eventDate.getUTCDate()).padStart(2, '0');

  function makeIcs(uid, title) {
    return [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTART:${y}${m}${d}T120000Z`,
      `DTEND:${y}${m}${d}T130000Z`,
      `SUMMARY:${title}`,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
  }

  const server = http.createServer((req, res) => {
    if (req.url === '/a.ics') {
      res.statusCode = 200;
      res.end(makeIcs('a-1', 'Feed A'));
    } else if (req.url === '/b.ics') {
      res.statusCode = 200;
      res.end(makeIcs('b-1', 'Feed B'));
    } else {
      res.statusCode = 404;
      res.end('missing');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const saved = {
    AUTH_SECRET: process.env.AUTH_SECRET,
    ICS_URL: process.env.ICS_URL,
    ICS_URLS: process.env.ICS_URLS,
  };
  try {
    process.env.AUTH_SECRET = 'integration-secret';
    delete process.env.ICS_URL;
    process.env.ICS_URLS = [
      `http://127.0.0.1:${port}/a.ics`,
      `http://127.0.0.1:${port}/b.ics`,
      `http://127.0.0.1:${port}/missing.ics`,
    ].join(',');

    const token = signToken('integration-secret');
    const res = createMockRes();
    await eventsHandler(
      { method: 'GET', headers: { cookie: `famcal_session=${token}` } },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.events.map((event) => event.title), ['Feed A', 'Feed B']);
    assert.deepEqual(
      res.body.events.map((event) => event.calendar),
      ['calendar-1', 'calendar-2'],
    );
    assert.equal(JSON.stringify(res.body).includes('127.0.0.1'), false);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => server.close(resolve));
  }
});
