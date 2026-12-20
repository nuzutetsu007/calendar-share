'use strict';

const PASSCODE_RE = /^\d{6}$/;

/**
 * Read and normalize configuration from environment variables.
 * Never includes secrets in error messages or return values beyond the
 * fields needed by the handlers.
 */
function getConfig(env = process.env) {
  const rawUrls = [env.ICS_URL, env.ICS_URLS]
    .filter((value) => typeof value === 'string' && value.length > 0)
    .join(',');

  const icsUrls = [];
  const seen = new Set();
  for (const part of rawUrls.split(',')) {
    const url = part.trim();
    if (url && !seen.has(url)) {
      seen.add(url);
      icsUrls.push(url);
    }
  }

  return {
    passcode: typeof env.PASSCODE === 'string' ? env.PASSCODE : '',
    authSecret: typeof env.AUTH_SECRET === 'string' ? env.AUTH_SECRET : '',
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
  getConfig,
  isValidPasscode,
  getIcsUrls,
};
