// A system that gives no answer about the helper is not one that says no.
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('./helpers/elevation-manager-harness');
const W = require('./helpers/elevation-system-machine');
const { ProbeHelper } = require('../dist/Modules/Elevation/system.js');
test.after(M.holdElectronStandIn());
const silent = (Which) =>
  W.createMachine(W.WINDOWS, (File, Args) =>
    Which.test(File) ? { Code: null, Stdout: '', Stderr: '' } : W.windows()(File, Args)
  );

test('a system too busy to answer is asked again until it does, and the server is told', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const H = M.load(t);
  H.Manager.Start();
  H.System.Probes[0].Resolve(await ProbeHelper(silent(/whoami/).Facts));
  await M.settled();
  assert.equal(H.Manager.Availability(true).Available, false);
  t.mock.timers.tick(5000);
  await M.settled();
  assert.equal(H.System.Probes.length, 2);
  H.System.Probes[1].Resolve(M.INSTALLED);
  await M.settled();
  assert.equal(H.Manager.Availability(true).Available, true);
  t.mock.timers.tick(600000);
  await M.settled();
  assert.equal(H.System.Probes.length, 2, 'and then left alone');
});

test('Task Scheduler not answering is no "not installed": the task file is not written again', async () => {
  const X = silent(/schtasks/);
  const R = await ProbeHelper(X.Facts);
  assert.equal(R.Unanswered, true);
  assert.equal(R.CanInstall, false);
  assert.equal(X.Written.length, 0);
});
