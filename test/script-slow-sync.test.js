// A run refused because its sync took too long leaves the files in place, so the
// next one runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const S = require('./helpers/script-elevation-harness');

test(
  'after a sync that took too long, the next run starts without syncing',
  { timeout: 60000 },
  async () => {
    let Syncs = 0;
    const H = await S.setup({
      resync: async ({ scriptFile }) => {
        Syncs++;
        await new Promise((R) => setTimeout(R, 36_000));
        fs.writeFileSync(scriptFile, S.BODY);
      },
    });
    fs.writeFileSync(H.scriptFile, 'stale\n');
    const First = await H.run(S.SERVER_ELEVATED);
    assert.match(String(First.result[0]), /took too long/);
    assert.equal(H.state.spawned.length, 0);
    // Not awaited to its end: the harness holds the program open until told otherwise.
    const Second = H.run(S.SERVER_ELEVATED);
    await Promise.race([Second, new Promise((R) => setTimeout(R, 1500))]);
    assert.equal(H.state.spawned.length, 1);
    assert.equal(Syncs, 1);
  }
);
