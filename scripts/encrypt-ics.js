'use strict';

const { encryptIcsUrl } = require('../lib/config');

function main() {
  const plaintext = process.argv[2];
  if (!plaintext) {
    process.stderr.write('Usage: node scripts/encrypt-ics.js <ICS_URL_or_comma_separated_URLs>\n');
    process.exitCode = 2;
    return;
  }

  const authSecret = process.env.AUTH_SECRET;
  if (!authSecret) {
    process.stderr.write('AUTH_SECRET is required in the environment.\n');
    process.exitCode = 2;
    return;
  }

  const encrypted = encryptIcsUrl(plaintext, authSecret);
  process.stdout.write(`${encrypted}\n`);
}

if (require.main === module) {
  try {
    main();
  } catch {
    process.stderr.write('Failed to encrypt ICS URL.\n');
    process.exitCode = 1;
  }
}

module.exports = { main };
