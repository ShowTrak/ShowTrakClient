const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks, withMocks, createSilentLogger } = require('./test-helpers');

// Covers src/Modules/Elevation/index.ts: what the config window and the server
// are told about administrator rights on this machine, installing and removing
// the helper, and how the broker is told to start it. The system (./system),
// the starter (./start) and the broker (./broker) are stand-ins that record
// what they are asked and answer when the test says so; the real ones have
// their own files (elevation-system, elevation-broker).

const MODULE_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'index.js');
const TEST_DIRECT = 'SHOWTRAK_ELEVATION_TEST';

// What the tests change of the process they run in, as it was found.
const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform');
const REAL_GETUID = Object.getOwnPropertyDescriptor(process, 'getuid');
const REAL_DIRECT = process.env[TEST_DIRECT];

// Electron, as the module finds it: an installed copy, and one run from source.
const SOURCE_FOLDER = path.join(os.tmpdir(), 'ShowTrakClient-source');
const PACKAGED = { app: { isPackaged: true, getAppPath: () => '/opt/ShowTrak Client/app.asar' } };
const FROM_SOURCE = { app: { isPackaged: false, getAppPath: () => SOURCE_FOLDER } };

// The module asks for electron when it needs to know something of it, not when
// it loads, so the stand-in has to be there for as long as a test runs, not
// only while the module is being loaded: one for the whole file, whose `app`
// is whatever the test at hand wants it to be.
let electron = PACKAGED;
const ElectronStandIn = {
  get app() {
    return electron.app;
  },
};
let releaseElectron;
const ElectronHeld = withMocks(
  { electron: ElectronStandIn },
  () =>
    new Promise((Resolve) => {
      releaseElectron = Resolve;
    })
);
test.after(async () => {
  releaseElectron();
  await ElectronHeld;
});

// What the system can say of the helper.
const INSTALLED = {
  Installed: true,
  CanInstall: false,
  CanRemove: true,
  Detail: 'Installed. The server can run scripts and Live Terminal sessions as administrator here.',
  ManualCommand: null,
};
const NOT_INSTALLED = {
  Installed: false,
  CanInstall: true,
  CanRemove: false,
  Detail: 'Not installed. Scripts and Live Terminal sessions run as this account.',
  ManualCommand: "sudo sh '/profile/AdministratorHelper-install.sh'",
};
const BY_HAND_ONLY = { ...NOT_INSTALLED, CanInstall: false };
const NO_SUDO = {
  Installed: false,
  CanInstall: false,
  CanRemove: false,
  Detail: 'This machine has no sudo, so there is nothing to start the helper with.',
  ManualCommand: null,
};

const CHECKING = {
  Mode: 'none',
  CanInstall: false,
  CanRemove: false,
  Detail: 'Checking...',
  ManualCommand: null,
  Busy: false,
};
const BUSY = 'Something is already waiting for approval.';

const COMMAND = { File: '/opt/ShowTrak Client/showtrak-client', Args: ['--administrator-helper'] };
const REMOVAL = {
  File: '/bin/sh',
  Args: ['-c', "set -e\nrm -f '/etc/sudoers.d/showtrak-client-helper-501'\n"],
};
const MEETING = { Socket: '/tmp/st-helper-AbCdEf/s', Secret: 'ab'.repeat(32) };
const REQUEST = { File: '/usr/local/bin/reset-desk', Args: ['--all'], Cwd: null, Env: {} };

function deferred() {
  const Later = {};
  Later.Promise = new Promise((Resolve, Reject) => {
    Later.Resolve = Resolve;
    Later.Reject = Reject;
  });
  return Later;
}

// Everything that was only waiting for an answer has had the time to act on it.
const settled = () => new Promise((Resolve) => setImmediate(Resolve));

// The Manager, on a machine made for the test.
//   Root      this app itself runs as root (macOS, Linux) or elevated (Windows)
//   Platform  the system to behave as, when it matters which
//   Electron  what electron says of the app (PACKAGED, FROM_SOURCE, ...)
//   Direct    the value of SHOWTRAK_ELEVATION_TEST (left unset otherwise)
function load(t, { Root = false, Platform = null, Electron = PACKAGED, Direct } = {}) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-elevation-'));
  const Note = path.join(Dir, 'Profile', 'AdministratorHelper.json');

  electron = Electron;
  if (Direct === undefined) delete process.env[TEST_DIRECT];
  else process.env[TEST_DIRECT] = Direct;
  if (Platform) Object.defineProperty(process, 'platform', { value: Platform, configurable: true });
  // Root or not is asked of the process on macOS and Linux, and of the machine
  // on Windows: both say the same here, whichever the test runs as.
  Object.defineProperty(process, 'getuid', {
    value: () => (Root ? 0 : 501),
    configurable: true,
    writable: true,
  });
  const Machine = { Elevated: Root, OnChange: null };

  t.after(() => {
    electron = PACKAGED;
    if (REAL_DIRECT === undefined) delete process.env[TEST_DIRECT];
    else process.env[TEST_DIRECT] = REAL_DIRECT;
    Object.defineProperty(process, 'platform', REAL_PLATFORM);
    if (REAL_GETUID) Object.defineProperty(process, 'getuid', REAL_GETUID);
    else delete process.getuid;
    fs.rmSync(Dir, { recursive: true, force: true });
  });

  // ./system: each question waits for the test to answer it.
  const System = {
    Asked: [],
    Probes: [],
    Installs: [],
    Tasks: [],
    Sudo: '/usr/bin/sudo',
    Removal: REMOVAL,
    RemovalFails: null,
  };
  const asking = (List) => (Facts) => {
    const Question = { Facts, ...deferred() };
    List.push(Question);
    return Question.Promise;
  };
  const Starts = [];
  const Brokers = [];
  const Broadcasts = [];
  const Logged = [];

  const { Manager } = loadWithMocks(MODULE_PATH, {
    '../AppData': { Manager: { GetProfileDirectory: () => path.join(Dir, 'Profile') } },
    '../Broadcast': { Manager: { emit: (...Args) => Broadcasts.push(Args), on: () => {} } },
    '../Logger': {
      CreateLogger: () => createSilentLogger({ log: (Message) => Logged.push(Message) }),
    },
    '../Terminal/machine': {
      GetMachineFacts: (OnChange) => {
        Machine.OnChange = OnChange;
        return { Wsl: false, Elevated: Machine.Elevated, SudoInline: false };
      },
    },
    './system': {
      RealFacts: (Overrides) => {
        System.Asked.push(Overrides);
        return { Real: true, ...Overrides };
      },
      ProbeHelper: asking(System.Probes),
      InstallHelper: asking(System.Installs),
      StartTask: asking(System.Tasks),
      RemovalCommand: async () => {
        if (System.RemovalFails) throw System.RemovalFails;
        return System.Removal;
      },
      CommandFor: () => COMMAND,
      FindSudo: () => System.Sudo,
      RendezvousFileFor: () => Note,
    },
    './start': {
      StartWithSudo: (...Args) => {
        const Start = { Args, Ended: null };
        Starts.push(Start);
        return {
          OnEnded: (Listener) => {
            Start.Ended = Listener;
          },
        };
      },
    },
    './broker': {
      CreateBroker: (Deps) => {
        const Broker = {
          Deps,
          Pipes: [],
          Ptys: [],
          Closed: 0,
          SpawnPipe: (Request) => {
            const Child = Object.assign(new EventEmitter(), { Request });
            Broker.Pipes.push(Child);
            return Child;
          },
          SpawnPty: (Request) => {
            const Pty = { Request };
            Broker.Ptys.push(Pty);
            return Pty;
          },
          IsConnected: () => false,
          Tries: 0,
          TryFails: null,
          Try: () => {
            Broker.Tries += 1;
            return Broker.TryFails ? Promise.reject(new Error(Broker.TryFails)) : Promise.resolve();
          },
          Close: () => {
            Broker.Closed += 1;
          },
        };
        Brokers.push(Broker);
        return Broker;
      },
    },
  });

  // Ask the machine again, and have it answer `Probe`.
  const answer = async (Probe) => {
    const Refreshed = Manager.Refresh();
    System.Probes.at(-1).Resolve(Probe);
    return Refreshed;
  };

  return { Manager, System, Machine, Starts, Brokers, Broadcasts, Logged, Dir, Note, answer };
}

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
