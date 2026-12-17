const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { withMocks } = require('./test-helpers');

// Covers src/Modules/Elevation/index.ts: running things through the helper
// (one broker, and how it is told to start the helper on each system), trying
// things out from source, a helper that will not start, and the reset for
// tests. The system, the starter and the broker are stand-ins made by
// test/helpers/elevation-manager-harness.js.

const {
  CHECKING,
  COMMAND,
  FROM_SOURCE,
  INSTALLED,
  MEETING,
  NOT_INSTALLED,
  NO_SUDO,
  PACKAGED,
  REQUEST,
  SOURCE_FOLDER,
  holdElectronStandIn,
  load,
  settled,
} = require('./helpers/elevation-manager-harness');

// Electron as the module finds it, for every test in this file.
test.after(holdElectronStandIn());

// --- Running things through the helper ---------------------------------------------

test('programs and terminals are handed to one broker, made when first needed', (t) => {
  const { Manager, Brokers, Logged } = load(t);
  assert.equal(Brokers.length, 0);

  const Terminal = { File: null, Args: [], Cwd: null, Env: {}, Cols: 100, Rows: 30 };
  const Child = Manager.SpawnPipe(REQUEST);
  const Pty = Manager.SpawnPty(Terminal);
  const Second = Manager.SpawnPipe({ ...REQUEST, Args: [] });

  assert.equal(Brokers.length, 1);
  assert.deepEqual(Brokers[0].Pipes, [Child, Second]);
  assert.deepEqual(Brokers[0].Ptys, [Pty]);
  assert.equal(Child.Request, REQUEST);
  assert.equal(Pty.Request, Terminal);

  // The broker listens in this account's temp folder, logs with the module's
  // logger, and insists on a helper that really has administrator rights.
  const { Deps } = Brokers[0];
  assert.equal(Deps.Platform, process.platform);
  assert.equal(Deps.TempDirectory, os.tmpdir());
  assert.equal(Deps.AllowUnelevated(), false);
  Deps.Log('Administrator helper connected (process 4321)');
  assert.deepEqual(Logged, ['Administrator helper connected (process 4321)']);
});

test('the app quitting lets the helper go, if there ever was one', (t) => {
  const { Manager, Brokers } = load(t);
  Manager.Shutdown();
  assert.equal(Brokers.length, 0, 'no helper is started just to be let go');

  Manager.SpawnPipe(REQUEST);
  assert.equal(Brokers[0].Closed, 0);
  Manager.Shutdown();
  assert.equal(Brokers[0].Closed, 1);
});

test('macOS and Linux: the helper is started through sudo, told where the client is listening', (t) => {
  for (const Platform of ['darwin', 'linux']) {
    const { Manager, System, Brokers, Starts, Note } = load(t, { Platform });
    Manager.SpawnPipe(REQUEST);
    const { Start, Cleanup } = Brokers[0].Deps;
    const Ended = [];

    Start(MEETING, (Why) => Ended.push(Why));
    assert.equal(Starts.length, 1, Platform);
    assert.deepEqual(Starts[0].Args.slice(0, 3), ['/usr/bin/sudo', COMMAND, MEETING], Platform);
    assert.equal(Starts[0].Args[3], process.env);
    assert.deepEqual(Ended, []);
    // What sudo says on its way out is the broker's to hear.
    Starts[0].Ended('sudo wants a password for it: the administrator helper is not installed');
    assert.deepEqual(Ended, [
      'sudo wants a password for it: the administrator helper is not installed',
    ]);

    // The meeting goes to the helper on its standard input: no note is left on
    // disk, and there is none to clear away.
    assert.equal(fs.existsSync(Note), false, Platform);
    Cleanup();
    assert.equal(System.Tasks.length, 0, Platform);

    // No sudo: nothing is started, and the reason is given at once.
    System.Sudo = null;
    Start(MEETING, (Why) => Ended.push(Why));
    assert.equal(Starts.length, 1, Platform);
    assert.equal(Ended.at(-1), 'this machine has no sudo', Platform);
  }
});

test('Windows: the helper is started by its task, and finds the client through a note in the profile folder', async (t) => {
  const { Manager, System, Brokers, Starts, Note } = load(t, { Platform: 'win32' });
  Manager.SpawnPipe(REQUEST);
  const { Start, Cleanup } = Brokers[0].Deps;
  const Ended = [];
  const start = () => {
    Start(MEETING, (Why) => Ended.push(Why));
    return System.Tasks.at(-1);
  };

  // A task takes no input: the note is there before the task is asked to run.
  const Task = start();
  assert.deepEqual(JSON.parse(fs.readFileSync(Note, 'utf8')), MEETING);
  if (path.sep === '/') assert.equal(fs.statSync(Note).mode & 0o777, 0o600);
  assert.equal(Task.Facts.Real, true);
  Task.Resolve({ Ok: true, Error: null });
  await settled();
  assert.deepEqual(Ended, [], 'started: the helper says the rest itself');
  assert.equal(Starts.length, 0, 'sudo has no part in it');

  // Once the helper has connected (or the wait is over) the note is cleared
  // away; clearing away what has already gone is no trouble.
  Cleanup();
  assert.equal(fs.existsSync(Note), false);
  Cleanup();

  // Task Scheduler refusing, in its words when it has any, or not answering.
  const Refusals = [
    [
      (Asked) =>
        Asked.Resolve({ Ok: false, Error: 'ERROR: The system cannot find the file specified.' }),
      'ERROR: The system cannot find the file specified.',
    ],
    [(Asked) => Asked.Resolve({ Ok: false, Error: null }), 'Task Scheduler refused'],
    [(Asked) => Asked.Reject(new Error('spawn UNKNOWN')), 'spawn UNKNOWN'],
    [(Asked) => Asked.Reject(undefined), 'Task Scheduler did not answer'],
  ];
  for (const [refuse, Why] of Refusals) {
    refuse(start());
    await settled();
    assert.equal(Ended.at(-1), Why);
  }
  assert.equal(Ended.length, Refusals.length);
});

// --- Trying things out from source ---------------------------------------------------

test("run from source with the test switch on, the helper is this account's own and nothing is asked of the system", async (t) => {
  const { Manager, System, Brokers, Starts, Note } = load(t, {
    Direct: 'direct',
    Electron: FROM_SOURCE,
    Platform: 'linux',
  });
  Manager.Start();
  assert.deepEqual(Manager.Status(), CHECKING);
  await settled();
  const Status = Manager.Status();
  assert.match(Status.Detail, /^Test mode: /);
  assert.deepEqual(
    { ...Status, Detail: '' },
    {
      Mode: 'helper',
      CanInstall: false,
      CanRemove: false,
      Detail: '',
      ManualCommand: null,
      Busy: false,
    }
  );
  assert.equal(System.Probes.length, 0, 'sudo was not asked');
  assert.deepEqual(Manager.Availability(true), { Available: true, Reason: null, Mode: 'helper' });
  assert.equal(Manager.Availability(false).Reason, 'unencrypted');

  // Started without sudo, as the app run from its folder; and accepted without
  // the rights it cannot have.
  Manager.SpawnPipe(REQUEST);
  const { Start, AllowUnelevated } = Brokers[0].Deps;
  assert.equal(AllowUnelevated(), true);
  const Ended = [];
  Start(MEETING, (Why) => Ended.push(Why));
  assert.deepEqual(Starts[0].Args.slice(0, 3), [null, COMMAND, MEETING]);
  assert.equal(System.Asked.at(-1).AppPath, SOURCE_FOLDER);
  Starts[0].Ended('it ended with code 1');
  assert.deepEqual(Ended, ['it ended with code 1']);
  assert.equal(fs.existsSync(Note), false);

  // Windows: started the same way, with the note the flag on its command line
  // names; Task Scheduler has no part in it.
  const Windows = load(t, { Direct: 'direct', Electron: FROM_SOURCE, Platform: 'win32' });
  Windows.Manager.SpawnPipe(REQUEST);
  Windows.Brokers[0].Deps.Start(MEETING, () => {});
  assert.deepEqual(JSON.parse(fs.readFileSync(Windows.Note, 'utf8')), MEETING);
  assert.deepEqual(Windows.Starts[0].Args.slice(0, 3), [null, COMMAND, MEETING]);
  assert.equal(Windows.System.Tasks.length, 0);
});

test('the test switch does nothing in an installed copy, or without electron saying the app is run from source', async (t) => {
  const ignored = async (Name, Options) => {
    const { Manager, System, Brokers, Starts } = load(t, { ...Options, Platform: 'linux' });
    // The system is asked, as ever.
    Manager.Start();
    await settled();
    assert.equal(System.Probes.length, 1, Name);
    assert.deepEqual(Manager.Status(), CHECKING, Name);
    System.Probes[0].Resolve(NO_SUDO);
    await settled();
    assert.equal(Manager.Mode(), null, Name);

    // And a helper is started through sudo, and has to have the rights.
    Manager.SpawnPipe(REQUEST);
    const { Start, AllowUnelevated } = Brokers[0].Deps;
    assert.equal(AllowUnelevated(), false, Name);
    Start(MEETING, () => {});
    assert.equal(Starts[0].Args[0], '/usr/bin/sudo', Name);
  };

  await ignored('an installed copy', { Direct: 'direct', Electron: PACKAGED });
  await ignored('an electron that does not say', { Direct: 'direct', Electron: { app: {} } });
  await ignored('an electron that cannot say where the app is', {
    Direct: 'direct',
    Electron: { app: { isPackaged: false } },
  });
  await ignored('an electron with no app', { Direct: 'direct', Electron: {} });
  await ignored('the switch set to something else', { Direct: '1', Electron: FROM_SOURCE });
  await ignored('the switch not set', { Electron: FROM_SOURCE });
  // Under plain node the electron package is only the path of a program.
  await withMocks({ electron: '/node_modules/electron/dist/electron' }, () =>
    ignored('electron that is only a path', { Direct: 'direct', Electron: FROM_SOURCE })
  );
});

test('run from source, the system is asked about the app folder too', (t) => {
  const { Manager, System } = load(t, { Electron: FROM_SOURCE });
  Manager.Start();
  assert.equal(System.Probes[0].Facts.AppPath, SOURCE_FOLDER);
  assert.equal(System.Probes[0].Facts.ExecPath, process.execPath);
});

// --- For tests ---------------------------------------------------------------------

// --- A helper that will not start ------------------------------------------------

const WONT_START = 'The administrator helper could not be started: sudo wants a password';
const START_FAILED = { Available: false, Reason: 'start-failed', Mode: null };

test('a helper that will not start: the machine is asked again and the server told, with nothing shown here', async (t) => {
  const { Manager, System, Brokers, Broadcasts, Logged, answer } = load(t);
  Manager.ResetForTesting(null, 20);
  await answer(INSTALLED);
  Manager.SpawnPipe(REQUEST);
  const Broker = Brokers.at(-1);
  const Asked = System.Probes.length;
  const Told = Broadcasts.length;

  Broker.Deps.OnStartFailed(WONT_START);
  // At once: the server is no longer offered what would fail.
  assert.deepEqual(Manager.Availability(true), START_FAILED);
  assert.equal(Broadcasts.length, Told + 1);
  assert.deepEqual(Broadcasts.at(-1), ['ElevationChanged']);
  assert.equal(System.Probes.length, Asked + 1);

  // Still installed: said in the config window, and tried again by itself.
  System.Probes.at(-1).Resolve(INSTALLED);
  await settled();
  const Status = Manager.Status();
  assert.equal(Status.Mode, 'helper');
  assert.match(Status.Detail, /installed, but it did not start/);
  assert.match(Status.Detail, /sudo wants a password/);
  Broker.TryFails = WONT_START;
  await new Promise((Resolve) => setTimeout(Resolve, 60));
  assert.equal(Broker.Tries, 1);
  // That try failing comes back the same way, and sets up the next.
  Broker.Deps.OnStartFailed(WONT_START);
  System.Probes.at(-1).Resolve(INSTALLED);
  await new Promise((Resolve) => setTimeout(Resolve, 60));
  assert.equal(Broker.Tries, 2);
  assert.deepEqual(Manager.Availability(true), START_FAILED);

  // It starts: offered again, everybody told, and no more tries.
  const Before = Broadcasts.length;
  Broker.Deps.OnStarted();
  assert.deepEqual(Manager.Availability(true), { Available: true, Reason: null, Mode: 'helper' });
  assert.equal(Broadcasts.length, Before + 1);
  assert.equal(Manager.Status().Detail, INSTALLED.Detail);
  await new Promise((Resolve) => setTimeout(Resolve, 60));
  assert.equal(Broker.Tries, 2);
  assert.ok(Logged.includes('The administrator helper starts again'));
});

test('a helper that will not start because it was removed: said as not installed, and left for somebody to install', async (t) => {
  const { Manager, System, Brokers, answer } = load(t);
  Manager.ResetForTesting(null, 20);
  await answer(INSTALLED);
  Manager.SpawnPipe(REQUEST);
  const Broker = Brokers.at(-1);

  Broker.Deps.OnStartFailed(WONT_START);
  System.Probes.at(-1).Resolve(NOT_INSTALLED);
  await settled();
  assert.deepEqual(Manager.Availability(true), {
    Available: false,
    Reason: 'not-installed',
    Mode: null,
  });
  assert.equal(Manager.Status().Detail, NOT_INSTALLED.Detail);
  // Installing asks for approval at the machine: never done by itself.
  await new Promise((Resolve) => setTimeout(Resolve, 60));
  assert.equal(Broker.Tries, 0);
  assert.equal(System.Installs.length, 0);

  // Installed again from the config window: offered again, nothing left over.
  const Installing = Manager.Install();
  System.Installs.at(-1).Resolve({ Ok: true });
  await settled();
  System.Probes.at(-1).Resolve(INSTALLED);
  await Installing;
  assert.deepEqual(Manager.Availability(true), { Available: true, Reason: null, Mode: 'helper' });
});

test('a helper starting without ever having failed tells nobody anything', async (t) => {
  const { Manager, Brokers, Broadcasts, answer } = load(t);
  await answer(INSTALLED);
  Manager.SpawnPipe(REQUEST);
  const Told = Broadcasts.length;
  Brokers.at(-1).Deps.OnStarted();
  assert.equal(Broadcasts.length, Told);
});

test("a reset forgets everything, and can put a machine of the test's own in place of the real one", async (t) => {
  const { Manager, System, Brokers, answer } = load(t);
  await answer(INSTALLED);
  Manager.SpawnPipe(REQUEST);
  void Manager.Install();
  assert.equal(Manager.Status().Busy, true);
  assert.equal(Manager.Mode(), 'helper');

  const Custom = { Platform: 'linux', Uid: 1000 };
  Manager.ResetForTesting(Custom);
  // Nothing known, nothing waiting, and the machine asked is the one given.
  assert.deepEqual(Manager.Status(), CHECKING);
  Manager.Start();
  assert.equal(System.Probes.length, 2);
  assert.equal(System.Probes[1].Facts, Custom);
  System.Probes[1].Resolve(NOT_INSTALLED);
  await settled();
  assert.equal(Manager.Status().CanInstall, true);

  // Installing is against that machine too; the broker is a new one.
  const Installing = assert.rejects(Manager.Install(), { message: 'Approval was not given.' });
  assert.equal(System.Installs.at(-1).Facts, Custom);
  System.Installs.at(-1).Resolve({ Ok: false, Error: 'Approval was not given.' });
  await settled();
  System.Probes.at(-1).Resolve(NOT_INSTALLED);
  await Installing;
  Manager.SpawnPipe(REQUEST);
  assert.equal(Brokers.length, 2);

  // Reset with nothing: the real machine again.
  Manager.ResetForTesting();
  assert.deepEqual(Manager.Status(), CHECKING);
  Manager.Start();
  assert.equal(System.Probes.at(-1).Facts.Real, true);
});
