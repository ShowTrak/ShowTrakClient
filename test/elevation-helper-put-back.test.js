// A helper that was taken away and put back outside the app.
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('./helpers/elevation-manager-harness');
test.after(M.holdElectronStandIn());

test('helper put back behind the app: Refresh leaves it start-failed with nobody retrying', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const H = M.load(t);
  await H.answer(M.INSTALLED);
  H.Manager.SpawnPipe(M.REQUEST);
  const Broker = H.Brokers[0];
  // The rule was taken away outside the app: the start fails, the probe says not installed.
  Broker.Deps.OnStartFailed('sudo wants a password for it');
  H.System.Probes.at(-1).Resolve(M.NOT_INSTALLED);
  await M.settled();
  // An administrator puts it back; the config window opens and asks again.
  await H.answer(M.INSTALLED);
  for (let i = 0; i < 60; i++) {
    t.mock.timers.tick(60_000);
    await M.settled();
  }
  assert.ok(
    Broker.Tries > 0 || H.Manager.Availability(true).Available,
    'either offered again or being retried'
  );
});
