const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/Modules/Elevation/index.ts: installing the administrator helper
// (waiting for approval at the machine, then asking it how things stand) and
// removing it (through the helper, which then is let go). The system, the
// starter and the broker are stand-ins made by
// test/helpers/elevation-manager-harness.js.

const {
  BUSY,
  INSTALLED,
  NOT_INSTALLED,
  REMOVAL,
  holdElectronStandIn,
  load,
  settled,
} = require('./helpers/elevation-manager-harness');

// Electron as the module finds it, for every test in this file.
test.after(holdElectronStandIn());

// --- Installing --------------------------------------------------------------------

test('installing waits for approval at the machine, then asks the machine how things stand', async (t) => {
  const { Manager, System, Broadcasts, Logged, answer } = load(t);
  await answer(NOT_INSTALLED);
  Broadcasts.length = 0;

  const Installing = Manager.Install();
  assert.equal(System.Installs.length, 1);
  assert.equal(System.Installs[0].Facts.Real, true);
  // Whoever is at the machine has a prompt in front of them: nothing else can
  // be started meanwhile, and the config window can say so.
  assert.deepEqual(Manager.Status(), {
    Mode: 'none',
    CanInstall: false,
    CanRemove: false,
    Detail: NOT_INSTALLED.Detail,
    ManualCommand: NOT_INSTALLED.ManualCommand,
    Busy: true,
  });
  assert.deepEqual(Broadcasts, [['ElevationChanged']]);

  System.Installs[0].Resolve({ Ok: true, Error: null });
  await settled();
  // Approved. What counts is what the machine says now, so it is asked; until
  // it has answered, the wait is not over.
  assert.equal(System.Probes.length, 2);
  assert.equal(Manager.Status().Busy, true);

  System.Probes[1].Resolve(INSTALLED);
  assert.deepEqual(await Installing, {
    Mode: 'helper',
    CanInstall: false,
    CanRemove: true,
    Detail: INSTALLED.Detail,
    ManualCommand: null,
    Busy: false,
  });
  // Waiting, the new answer, no longer waiting.
  assert.equal(Broadcasts.length, 3);
  assert.ok(Logged.includes('Administrator helper installed'));
});

test('while one change waits for approval, another is refused and the first carries on', async (t) => {
  const { Manager, System, Brokers, answer } = load(t);
  await answer(NOT_INSTALLED);

  const Installing = Manager.Install();
  await assert.rejects(Manager.Install(), { message: BUSY });
  await assert.rejects(Manager.Remove(), { message: BUSY });
  assert.equal(System.Installs.length, 1, 'nobody was asked twice');
  assert.equal(Brokers.length, 0, 'and nothing was removed');
  assert.equal(Manager.Status().Busy, true, 'the refusal did not end the wait');

  System.Installs[0].Resolve({ Ok: true, Error: null });
  await settled();
  System.Probes.at(-1).Resolve(INSTALLED);
  assert.equal((await Installing).Mode, 'helper');

  // Over: the next change is accepted.
  const Removing = Manager.Remove();
  assert.equal(Manager.Status().Busy, true);
  await settled();
  Brokers[0].Pipes[0].emit('close', 0, null);
  await settled();
  System.Probes.at(-1).Resolve(NOT_INSTALLED);
  assert.equal((await Removing).Mode, 'none');
});

test('installing that fails says why, and still asks the machine how things stand', async (t) => {
  const { Manager, System, Logged, answer } = load(t);
  await answer(NOT_INSTALLED);

  // What the system did, and what the install is to fail with.
  const Failures = [
    [
      (Install) => Install.Resolve({ Ok: false, Error: 'Approval was not given.' }),
      'Approval was not given.',
    ],
    [(Install) => Install.Resolve({ Ok: false, Error: null }), 'The helper was not installed.'],
    [(Install) => Install.Reject(new Error('spawn osascript ENOENT')), 'spawn osascript ENOENT'],
    [(Install) => Install.Reject(undefined), 'It did not work'],
  ];
  for (const [fail, Message] of Failures) {
    const Asked = System.Probes.length;
    const Outcome = assert.rejects(Manager.Install(), { message: Message });
    fail(System.Installs.at(-1));
    await settled();
    assert.equal(System.Probes.length, Asked + 1, Message);
    assert.equal(Manager.Status().Busy, true, Message);
    System.Probes.at(-1).Resolve(NOT_INSTALLED);
    await Outcome;
    // Back to how it was, ready to be tried again.
    assert.equal(Manager.Status().Busy, false, Message);
    assert.equal(Manager.Status().CanInstall, true, Message);
  }
  assert.equal(System.Installs.length, Failures.length);
  assert.equal(Logged.includes('Administrator helper installed'), false);
});

// The installing went through and the machine still says no: a sudo that reads
// the rule another way, a task Windows will not start. Said, instead of a
// section that quietly stays off.
test('an install the machine does not honour is said to have failed', async (t) => {
  const { Manager, System, Logged, answer } = load(t);
  await answer(NOT_INSTALLED);

  const Outcome = assert.rejects(Manager.Install(), {
    message:
      'It was installed, but this machine still does not let ShowTrak Client start the helper.',
  });
  System.Installs[0].Resolve({ Ok: true, Error: null });
  await settled();
  System.Probes.at(-1).Resolve(NOT_INSTALLED);
  await Outcome;

  assert.equal(Manager.Status().Mode, 'none');
  assert.equal(Manager.Status().Busy, false);
  assert.equal(Manager.Status().CanInstall, true, 'and it can be tried again');
  assert.equal(Logged.includes('Administrator helper installed'), false);
});

// --- Removing ----------------------------------------------------------------------

test('removing has the helper undo what lets it start, then lets it go', async (t) => {
  const { Manager, System, Brokers, Broadcasts, Logged, answer } = load(t);
  await answer(INSTALLED);
  Broadcasts.length = 0;

  const Removing = Manager.Remove();
  assert.deepEqual(Manager.Status(), {
    Mode: 'helper',
    CanInstall: false,
    CanRemove: false,
    Detail: INSTALLED.Detail,
    ManualCommand: null,
    Busy: true,
  });
  await settled();

  // Run by the helper, which has the rights: nobody at the machine is asked.
  assert.equal(System.Installs.length, 0);
  assert.equal(Brokers.length, 1);
  assert.equal(Brokers[0].Pipes.length, 1);
  assert.deepEqual(Brokers[0].Pipes[0].Request, {
    File: REMOVAL.File,
    Args: REMOVAL.Args,
    Cwd: null,
    Env: {},
  });
  assert.equal(Brokers[0].Closed, 0, 'not let go before it has finished');
  assert.equal(System.Probes.length, 1);

  Brokers[0].Pipes[0].emit('close', 0, null);
  await settled();
  // It has just given up what let it start: no use keeping it.
  assert.equal(Brokers[0].Closed, 1);
  assert.equal(System.Probes.length, 2);
  assert.equal(Manager.Status().Busy, true);

  System.Probes[1].Resolve(NOT_INSTALLED);
  assert.deepEqual(await Removing, {
    Mode: 'none',
    CanInstall: true,
    CanRemove: false,
    Detail: NOT_INSTALLED.Detail,
    ManualCommand: NOT_INSTALLED.ManualCommand,
    Busy: false,
  });
  assert.equal(Broadcasts.length, 3);
  assert.ok(Logged.includes('Administrator helper removed'));
});

test('removed, and the machine still starts the helper: said, not reported as removed', async (t) => {
  // Something that is not this app's lets the account start it: a sudo rule
  // an administrator wrote by hand, say. What this app put there is gone, and
  // the section would otherwise sit at "Installed" after a "removed".
  const { Manager, System, Brokers, Logged, answer } = load(t);
  await answer(INSTALLED);
  const Outcome = assert.rejects(Manager.Remove(), {
    message:
      'What ShowTrak Client installed has been removed, but something else on this machine still lets this account start the helper as administrator.',
  });
  await settled();
  Brokers[0].Pipes[0].emit('close', 0, null);
  await settled();
  System.Probes.at(-1).Resolve(INSTALLED);
  await Outcome;
  assert.equal(Manager.Status().Mode, 'helper');
  assert.equal(Manager.Status().Busy, false);
  assert.equal(Logged.includes('Administrator helper removed'), false);
});

test('removing that fails says so, and still asks the machine how things stand', async (t) => {
  const { Manager, System, Brokers, Logged, answer } = load(t);
  await answer(INSTALLED);

  // How the helper's attempt ended, what removing fails with, and whether the
  // helper was let go afterwards (it is, whenever it ran at all).
  const NOT_STARTED = 'The administrator helper could not be started: sudo wants a password for it';
  const Failures = [
    [(Child) => Child.emit('close', 1, null), 'The helper could not be removed.', 1],
    [(Child) => Child.emit('close', null, 'SIGKILL'), 'The helper could not be removed.', 1],
    [(Child) => Child.emit('error', new Error(NOT_STARTED)), NOT_STARTED, 0],
  ];
  for (const [end, Message, Closed] of Failures) {
    const Asked = System.Probes.length;
    const ClosedBefore = Brokers[0]?.Closed ?? 0;
    const Outcome = assert.rejects(Manager.Remove(), { message: Message });
    await settled();
    end(Brokers[0].Pipes.at(-1));
    await settled();
    assert.equal(Brokers[0].Closed - ClosedBefore, Closed, Message);
    assert.equal(System.Probes.length, Asked + 1, Message);
    System.Probes.at(-1).Resolve(INSTALLED);
    await Outcome;
    assert.equal(Manager.Status().Busy, false, Message);
    assert.equal(Manager.Status().CanRemove, true, Message);
  }
  assert.equal(Brokers.length, 1, 'the same broker each time');
  assert.equal(Logged.includes('Administrator helper removed'), false);
});

test('with nothing of this app to remove, the helper is not started to remove it', async (t) => {
  const { Manager, System, Brokers, answer } = load(t);
  await answer(INSTALLED);

  System.Removal = null;
  const Nothing = assert.rejects(Manager.Remove(), {
    message: 'There is nothing of ShowTrak Client to remove.',
  });
  await settled();
  System.Probes.at(-1).Resolve(INSTALLED);
  await Nothing;

  // Not being able to find out what to remove ends the same way.
  System.RemovalFails = new Error('whoami did not answer');
  const Unknown = assert.rejects(Manager.Remove(), { message: 'whoami did not answer' });
  await settled();
  System.Probes.at(-1).Resolve(INSTALLED);
  await Unknown;

  assert.equal(Brokers.length, 0);
  assert.equal(System.Probes.length, 3);
  assert.equal(Manager.Status().Busy, false);
});

// --- Uninstalling the client (Windows) -------------------------------------------------

test('uninstalling: the helper is only started when there is a task only it can delete', async (t) => {
  for (const Outcome of ['none', 'deleted']) {
    const { Manager, System, Brokers } = load(t, { Platform: 'win32' });
    System.TaskDeletion = Outcome;
    await Manager.RemoveForUninstall();
    assert.equal(Brokers.length, 0, Outcome);
    // Looking for a helper writes what would install one: not as the app goes.
    assert.equal(System.Probes.length, 0, Outcome);
  }

  const { Manager, System, Brokers } = load(t, { Platform: 'win32' });
  const Removing = Manager.RemoveForUninstall();
  await settled();
  assert.equal(System.Installs.length, 0);
  assert.deepEqual(Brokers[0].Pipes[0].Request, {
    File: REMOVAL.File,
    Args: REMOVAL.Args,
    Cwd: null,
    Env: {},
  });
  Brokers[0].Pipes[0].emit('close', 0, null);
  await settled();
  assert.equal(Brokers[0].Closed, 1, 'and let go');
  let Done = false;
  Removing.then(() => (Done = true));
  await settled();
  assert.equal(Done, false, 'still running the program that is about to be deleted');
  Brokers[0].End();
  await Removing;
});

test('uninstalling: a helper that cannot do it is an error for the log', async (t) => {
  const { Manager, Brokers } = load(t, { Platform: 'win32' });
  const Failed = assert.rejects(Manager.RemoveForUninstall(), {
    message: 'The helper could not be removed.',
  });
  await settled();
  Brokers[0].Pipes[0].emit('close', 1, null);
  Brokers[0].End();
  await Failed;
});
