'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { expandICS } = require('../lib/ics');
const { encryptPayload } = require('../lib/static-crypto');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_SOURCE_DIR = path.join(REPO_ROOT, 'gh-pages');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'dist');
const FETCH_TIMEOUT_MS = 10000;

function parseIcsUrls(env) {
  const rawParts = [];
  if (typeof env.ICS_URL === 'string' && env.ICS_URL.length > 0) {
    rawParts.push(env.ICS_URL);
  }
  if (typeof env.ICS_URLS === 'string' && env.ICS_URLS.length > 0) {
    rawParts.push(env.ICS_URLS);
  }

  const urls = [];
  const seen = new Set();
  for (const part of rawParts.join(',').split(',')) {
    const url = part.trim();
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

function normalizeEvent(event) {
  return {
    id: String(event.id || ''),
    title: String(event.title || ''),
    start: String(event.start || ''),
    end: String(event.end || ''),
    allDay: Boolean(event.allDay),
    location: String(event.location || ''),
    description: String(event.description || ''),
    calendar: String(event.calendar || ''),
  };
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

async function fetchFeed(url, index, now) {
  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.1',
        'User-Agent': 'family-calendar-api/1.0',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    const error = new Error('feed request failed');
    error.feedFailure = 'network error';
    throw error;
  }

  if (!response.ok) {
    const error = new Error(`feed request failed with HTTP ${response.status}`);
    error.feedFailure = `HTTP ${response.status}`;
    throw error;
  }

  let text;
  try {
    text = await response.text();
  } catch {
    const error = new Error('failed to read feed response');
    error.feedFailure = 'response read error';
    throw error;
  }

  try {
    return expandICS(text, {
      now,
      calendar: `calendar-${index + 1}`,
    });
  } catch {
    const error = new Error('failed to parse ICS feed');
    error.feedFailure = 'parse error';
    throw error;
  }
}

function resolveSourceDir(env) {
  const override = typeof env.GH_PAGES_DIR === 'string' && env.GH_PAGES_DIR.length > 0
    ? env.GH_PAGES_DIR
    : '';
  return override ? path.resolve(override) : DEFAULT_SOURCE_DIR;
}

function resolveOutDir(env) {
  const override = typeof env.DIST_DIR === 'string' && env.DIST_DIR.length > 0
    ? env.DIST_DIR
    : '';
  return override ? path.resolve(override) : DEFAULT_OUT_DIR;
}

async function build(env = process.env, options = {}) {
  const token = typeof env.CAL_TOKEN === 'string' ? env.CAL_TOKEN : '';
  if (token.length === 0 || token.trim().length === 0) {
    throw new Error(
      'CAL_TOKEN is required. Set it to a long random token (for example, `openssl rand -base64 32`).',
    );
  }

  const urls = parseIcsUrls(env);
  if (urls.length === 0) {
    throw new Error('ICS_URL (or ICS_URLS) is required in the environment.');
  }

  const sourceDir = resolveSourceDir(env);
  let sourceStat;
  try {
    sourceStat = fs.statSync(sourceDir);
  } catch {
    sourceStat = null;
  }
  if (!sourceStat || !sourceStat.isDirectory()) {
    throw new Error(
      'gh-pages/ directory is missing. Create gh-pages/ containing index.html, style.css, and app.js before building.',
    );
  }

  const now = options.now instanceof Date ? options.now : new Date();
  const results = await Promise.allSettled(
    urls.map((url, index) => fetchFeed(url, index, now)),
  );

  const collected = [];
  let successCount = 0;
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index];
    if (result.status === 'fulfilled') {
      successCount += 1;
      collected.push(...result.value);
    } else {
      const reason = result.reason && result.reason.feedFailure
        ? result.reason.feedFailure
        : 'request failed';
      process.stderr.write(`Warning: feed ${index + 1} failed to load (${reason}).\n`);
    }
  }

  if (successCount === 0) {
    throw new Error('all ICS feeds failed to load; refusing to publish an empty calendar.');
  }

  const events = sortEvents(collected.map(normalizeEvent));
  const payload = {
    updated_at: (options.now instanceof Date ? options.now : new Date()).toISOString(),
    events,
  };
  const envelope = encryptPayload(JSON.stringify(payload), token);

  const outDir = resolveOutDir(env);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.cpSync(sourceDir, outDir, { recursive: true });

  const outputFile = path.join(outDir, 'data.enc.json');
  const serialized = `${JSON.stringify(envelope)}\n`;
  fs.writeFileSync(outputFile, serialized, 'utf8');
  const outputBytes = Buffer.byteLength(serialized, 'utf8');

  return {
    eventCount: events.length,
    outputDir: outDir,
    outputFile,
    outputBytes,
  };
}

async function main() {
  const summary = await build(process.env);
  process.stdout.write(
    [
      `Built GitHub Pages payload with ${summary.eventCount} event(s).`,
      `Output directory: ${summary.outputDir}`,
      `Encrypted file: ${summary.outputFile} (${summary.outputBytes} bytes)`,
    ].join('\n') + '\n',
  );
}

if (require.main === module) {
  main().catch((error) => {
    const message = error && typeof error.message === 'string'
      ? error.message
      : 'unknown error';
    process.stderr.write(`Build failed: ${message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  build,
  parseIcsUrls,
  normalizeEvent,
  sortEvents,
};
