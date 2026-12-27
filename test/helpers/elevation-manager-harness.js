const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks, withMocks, createSilentLogger } = require('../test-helpers');

// The Elevation module (src/Modules/Elevation/index.ts) on a machine made for
// the test, for the elevation-manager*.test.js files: `load` gives the Manager
// with the system (./system), the starter (./start) and the broker (./broker)
// as stand-ins that record what they are asked and answer when the test says
// so, and puts the platform, root, electron and the test switch the test asks
// for in place until it ends. `holdElectronStandIn` puts the electron those
// tests see in place for a whole file. With them, what the system can say of
// the helper, and the requests and meetings the tests hand on.

const MODULE_PATH = path.join(__dirname, '..', '..', 'dist', 'Modules', 'Elevation', 'index.js');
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

// Puts the stand-in in place for the rest of the test file, and returns what
// takes it away again: call it at the top of the file, and hand what it returns
// to `test.after`.
function holdElectronStandIn() {
  let releaseElectron;
  const ElectronHeld = withMocks(
    { electron: ElectronStandIn },
    () =>
      new Promise((Resolve) => {
        releaseElectron = Resolve;
      })
  );
  return async () => {
    releaseElectron();
    await ElectronHeld;
  };
}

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
    // What deleting the task without the helper comes to (Windows, uninstalling).
    TaskDeletion: 'refused',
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
      DeleteTaskAsAccount: async () => System.TaskDeletion,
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
        const Ending = new Promise((Resolve) => {
          Broker.End = Resolve;
        });
        Broker.Ended = () => Ending;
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

module.exports = {
  BUSY,
  BY_HAND_ONLY,
  CHECKING,
  COMMAND,
  FROM_SOURCE,
  INSTALLED,
  MEETING,
  NOT_INSTALLED,
  NO_SUDO,
  PACKAGED,
  REMOVAL,
  REQUEST,
  SOURCE_FOLDER,
  holdElectronStandIn,
  load,
  settled,
};
