// Where sudo-rs says its version.
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('./helpers/elevation-system-machine');
const { ProbeHelper } = require('../dist/Modules/Elevation/system.js');

test('sudo-rs 0.2.8 (Ubuntu 25.10) says its version on stderr: the rule still suits it', async () => {
  const { Facts, Written } = W.createMachine(W.LINUX);
  const Run = Facts.Run;
  Facts.Run = async (F, A, T) =>
    A[0] === '--version' ? { Code: 0, Stdout: '', Stderr: 'sudo-rs 0.2.8\n' } : Run(F, A, T);
  await ProbeHelper(Facts);
  const Rule = Written.find((X) => /sudoers$/.test(X.File)).Contents;
  assert.match(Rule, /ShowTrak\?Client/);
});
