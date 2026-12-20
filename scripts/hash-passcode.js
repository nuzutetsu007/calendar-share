'use strict';

const { hashPasscode, isValidPasscode } = require('../lib/config');

function main() {
  const code = process.argv[2];
  if (!isValidPasscode(code)) {
    process.stderr.write('Usage: node scripts/hash-passcode.js <6-digit-passcode>\n');
    process.exitCode = 2;
    return;
  }
  process.stdout.write(`${hashPasscode(code)}\n`);
}

if (require.main === module) {
  try {
    main();
  } catch {
    process.stderr.write('Failed to hash passcode.\n');
    process.exitCode = 1;
  }
}

module.exports = { main };
