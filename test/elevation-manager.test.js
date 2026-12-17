const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

// Covers src/Modules/Elevation/index.ts: what the config window and the server
// are told about administrator rights on this machine, installing and removing
// the helper, and how the broker is told to start it. The system (./system),
// the starter (./start) and the broker (./broker) are stand-ins that record
// what they are asked and answer when the test says so; the real ones have
// their own files (elevation-system, elevation-broker).

// This file: how things stand, and what the server is told. Installing and
// removing, and running things through the helper, have files of their own
// (elevation-manager-install, -helper). The stand-ins and the machine they run
// on are made by test/helpers/elevation-manager-harness.js.

const {
  BY_HAND_ONLY,
  CHECKING,
  INSTALLED,
  NOT_INSTALLED,
  NO_SUDO,
  holdElectronStandIn,
  load,
  settled,
} = require('./helpers/elevation-manager-harness');

// Electron as the module finds it, for every test in this file.
test.after(holdElectronStandIn());

// --- How things stand ------------------------------------------------------------

test('wanting to know how things stand never asks the system: the app starting does, once', async (t) => {
  const { Manager, System, Broadcasts, Dir } = load(t);
  // Asking is running sudo or Task Scheduler: not done for being loaded, or
  // because the config window or the server wanted to know.
  assert.deepEqual(Manager.Status(), CHECKING);
  assert.equal(Manager.Mode(), null);
  assert.equal(Manager.Availability(true).Available, false);
  await settled();
  assert.equal(System.Probes.length, 0);

  Manager.Start();
  Manager.Start();
  assert.equal(System.Probes.length, 1);
  assert.deepEqual(Manager.Status(), CHECKING, 'asked in the background: nothing waits for it');
  assert.deepEqual(Broadcasts, []);
  // Asked about this copy of the app, and where it keeps its files.
  assert.deepEqual(System.Probes[0].Facts, {
    Real: true,
    ExecPath: process.execPath,
    AppPath: null,
    ProfileDirectory: path.join(Dir, 'Profile'),
    HomeDirectory: os.homedir(),
  });

  System.Probes[0].Resolve(INSTALLED);
  await settled();
  assert.deepEqual(Manager.Status(), {
    Mode: 'helper',
    CanInstall: false,
    CanRemove: true,
    Detail: INSTALLED.Detail,
    ManualCommand: null,
    Busy: false,
  });
  assert.equal(Manager.Mode(), 'helper');
  assert.deepEqual(Broadcasts, [['ElevationChanged']]);

  // Knowing the answer, it does not ask again by itself.
  Manager.Start();
  Manager.Status();
  assert.equal(System.Probes.length, 1);
});

test('a machine without the helper says what installing it would take', async (t) => {
  const { Manager, System } = load(t);
  Manager.Start();
  System.Probes[0].Resolve(NOT_INSTALLED);
  await settled();
  assert.deepEqual(Manager.Status(), {
    Mode: 'none',
    CanInstall: true,
    CanRemove: false,
    Detail: NOT_INSTALLED.Detail,
    ManualCommand: NOT_INSTALLED.ManualCommand,
    Busy: false,
  });
  assert.equal(Manager.Mode(), null);
});

test('asking again answers with what the machine says now, and tells everybody only when that is new', async (t) => {
  const { System, Broadcasts, answer } = load(t);
  // Nobody had asked yet: this is the first answer there is.
  assert.equal((await answer(NOT_INSTALLED)).Mode, 'none');
  assert.equal(System.Probes.length, 1);
  assert.equal(Broadcasts.length, 1);

  // The same answer again, from a new look at the machine: nothing to tell.
  assert.equal((await answer({ ...NOT_INSTALLED })).Mode, 'none');
  assert.equal(System.Probes.length, 2);
  assert.equal(Broadcasts.length, 1);

  // Installed by hand in the meantime.
  assert.deepEqual(await answer(INSTALLED), {
    Mode: 'helper',
    CanInstall: false,
    CanRemove: true,
    Detail: INSTALLED.Detail,
    ManualCommand: null,
    Busy: false,
  });
  assert.equal(Broadcasts.length, 2);
  assert.equal((await answer({ ...INSTALLED })).Mode, 'helper');
  assert.equal(Broadcasts.length, 2);

  // Only the words changed: that is new too.
  await answer({ ...INSTALLED, Detail: 'Installed for a copy somewhere else.' });
  assert.equal(Broadcasts.length, 3);
  assert.ok(Broadcasts.every((Sent) => Sent.length === 1 && Sent[0] === 'ElevationChanged'));
});

test('an answer to an earlier question does not replace the answer to a later one', async (t) => {
  // Asked at launch; asked again before that was answered (the config window
  // opened, or something was installed). The later look is of the machine as
  // it is now: the earlier one, arriving last, describes it as it was.
  const { Manager, System, Broadcasts } = load(t);
  Manager.Start();
  const Refreshed = Manager.Refresh();
  assert.equal(System.Probes.length, 2);

  System.Probes[1].Resolve(INSTALLED);
  assert.equal((await Refreshed).Mode, 'helper');
  assert.equal(Broadcasts.length, 1);

  System.Probes[0].Resolve(NOT_INSTALLED);
  await settled();
  assert.equal(Manager.Status().Mode, 'helper', 'still what the latest look found');
  assert.equal(Broadcasts.length, 1, 'and nobody is told otherwise');

  // The next look is believed as ever.
  System.Probes.length = 0;
  const Again = Manager.Refresh();
  System.Probes[0].Resolve(NOT_INSTALLED);
  assert.equal((await Again).Mode, 'none');
});

test('a machine that cannot be asked says so, instead of guessing', async (t) => {
  const { Manager, System, Broadcasts, answer } = load(t);
  Manager.Start();
  System.Probes[0].Reject(new Error('spawn EPERM'));
  await settled();
  assert.deepEqual(Manager.Status(), {
    Mode: 'none',
    CanInstall: false,
    CanRemove: false,
    Detail: 'Could not find out: spawn EPERM',
    ManualCommand: null,
    Busy: false,
  });
  assert.equal(Manager.Mode(), null);
  assert.equal(Broadcasts.length, 1);

  // Failed without a word.
  const Again = Manager.Refresh();
  System.Probes[1].Reject(undefined);
  assert.equal((await Again).Detail, 'Could not find out: the system did not answer');

  // And it is not the last word: the next look can still find the helper.
  assert.equal((await answer(INSTALLED)).Mode, 'helper');
});

test('an app that is itself running as administrator needs no helper, whatever the system says of one', async (t) => {
  for (const Platform of ['darwin', 'linux', 'win32']) {
    const { Manager, answer } = load(t, { Root: true, Platform });
    const native = () => {
      const Status = Manager.Status();
      assert.match(Status.Detail, /itself running as administrator/, Platform);
      assert.deepEqual(
        { ...Status, Detail: '' },
        {
          Mode: 'native',
          CanInstall: false,
          CanRemove: false,
          Detail: '',
          ManualCommand: null,
          Busy: false,
        },
        Platform
      );
      assert.equal(Manager.Mode(), 'native', Platform);
    };
    // Before anything is known of a helper, and with or without one.
    native();
    for (const Probe of [NO_SUDO, NOT_INSTALLED, INSTALLED]) {
      await answer(Probe);
      native();
    }
  }
});

test('Windows: finding out later that the app is running elevated is passed on', async (t) => {
  const { Manager, Machine, Broadcasts } = load(t, { Platform: 'win32' });
  // Not known yet: the cautious answer stands.
  assert.equal(Manager.Status().Mode, 'none');
  assert.equal(typeof Machine.OnChange, 'function');

  Machine.Elevated = true;
  Machine.OnChange();
  assert.deepEqual(Broadcasts.at(-1), ['ElevationChanged']);
  assert.equal(Manager.Status().Mode, 'native');
  assert.equal(Manager.Mode(), 'native');
});

// --- What the server is told -------------------------------------------------------

test('the server is offered administrator rights only over an encrypted connection, and only when there is a helper', async (t) => {
  const { Manager, answer } = load(t);
  const UNENCRYPTED = { Available: false, Reason: 'unencrypted', Mode: null };
  const NOT_THERE = { Available: false, Reason: 'not-installed', Mode: null };

  // Before the machine has answered: nothing is offered, and nothing ruled out.
  assert.deepEqual(Manager.Availability(true), NOT_THERE);
  assert.deepEqual(Manager.Availability(false), UNENCRYPTED);

  await answer(INSTALLED);
  assert.deepEqual(Manager.Availability(true), { Available: true, Reason: null, Mode: 'helper' });
  assert.deepEqual(Manager.Availability(false), UNENCRYPTED);

  // It could be installed: from the config window, or at least by hand.
  await answer(NOT_INSTALLED);
  assert.deepEqual(Manager.Availability(true), NOT_THERE);
  assert.deepEqual(Manager.Availability(false), UNENCRYPTED);
  await answer(BY_HAND_ONLY);
  assert.deepEqual(Manager.Availability(true), NOT_THERE);

  // It could not: this machine has no way to do it.
  await answer(NO_SUDO);
  assert.deepEqual(Manager.Availability(true), {
    Available: false,
    Reason: 'unsupported',
    Mode: null,
  });
  // Whatever else is true, an unencrypted connection is the reason given.
  assert.deepEqual(Manager.Availability(false), UNENCRYPTED);
});

test('an app running as administrator says so on any connection: what it starts has the rights anyway', (t) => {
  const { Manager } = load(t, { Root: true });
  const NATIVE = { Available: true, Reason: null, Mode: 'native' };
  assert.deepEqual(Manager.Availability(true), NATIVE);
  assert.deepEqual(Manager.Availability(false), NATIVE);
});
