const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

// The broker of src/Modules/Elevation/broker.ts against the real helper loop
// (helper-process.ts and helper-core.ts), for the elevation-broker*.test.js
// files: `createHarness` makes a broker whose `Start` runs the helper's own
// loop in this process, over a real local socket, with recording
// pseudo-terminals and node itself as the program it starts. What else is here
// is what those tests ask it for: programs, shells, what the helper says first,
// and ways to wait for things.

const ELEVATION = path.join(__dirname, '..', '..', 'dist', 'Modules', 'Elevation');

const { CreateBroker } = require(path.join(ELEVATION, 'broker.js'));
const { RunHelper } = require(path.join(ELEVATION, 'helper-process.js'));
const { CreateReader, Encode, Prove, WIRE_VERSION } = require(path.join(ELEVATION, 'wire.js'));

const POSIX = process.platform !== 'win32';
const REAL_CONNECT = net.connect;
// How long anything here is waited for before the test fails instead of hanging.
const WAIT_MS = 10_000;
// How long the helper stays with nothing to do. Short, because that is also
// how often it looks: a helper whose client has gone stops within this.
const IDLE_MS = 25;
const STOPPED = 'The administrator helper stopped';
const NOT_THE_HELPER = 'What connected was not the administrator helper';

// What node needs to start at all (Windows will not run it without
// SystemRoot), and nothing else of whoever is running the tests.
const CHILD_ENV = Object.fromEntries(
  ['PATH', 'Path', 'SystemRoot']
    .filter((Name) => typeof process.env[Name] === 'string')
    .map((Name) => [Name, process.env[Name]])
);

function within(Waited, What, Ms = WAIT_MS) {
  let Timer;
  const TimedOut = new Promise((_Resolve, Reject) => {
    Timer = setTimeout(() => Reject(new Error(`Timed out waiting for ${What}`)), Ms);
  });
  return Promise.race([Waited, TimedOut]).finally(() => clearTimeout(Timer));
}

async function until(Check, What) {
  const Deadline = Date.now() + WAIT_MS;
  while (!Check()) {
    if (Date.now() > Deadline) throw new Error(`Timed out waiting for ${What}`);
    await new Promise((Resolve) => setTimeout(Resolve, 2));
  }
}

// A program for the helper to start: node, running `Script`.
const program = (Script, ...Args) => ({
  File: process.execPath,
  Args: ['-e', Script, ...Args],
  Cwd: null,
  Env: { ...CHILD_ENV },
});

// Says it is running, then runs until the file named first exists; writes the
// file named second (if any) to show it ended by itself. Gives up after half a
// minute whatever happens, so a failed test leaves nothing behind for long.
const HELD = `
  const fs = require('fs');
  const [Release, Finished] = process.argv.slice(1);
  process.stdout.write('ready');
  const Timer = setInterval(() => {
    if (!fs.existsSync(Release)) return;
    clearInterval(Timer);
    if (Finished) fs.writeFileSync(Finished, 'finished');
  }, 5);
  setTimeout(() => process.exit(9), 30000).unref();
`;

// A login shell of the helper's own account, at an ordinary size.
const shell = (Overrides = {}) => ({
  File: null,
  Args: [],
  Cwd: null,
  Env: { TERM: 'xterm-256color' },
  Cols: 100,
  Rows: 30,
  ...Overrides,
});

// Everything a program started through the broker says of itself, in order.
function watch(Child) {
  const Seen = { Child, Events: [], Stdout: [], Stderr: [], Error: null };
  Child.on('spawn', () => Seen.Events.push(['spawn', Child.pid]));
  Child.stdout.on('data', (Data) => Seen.Stdout.push(Data));
  Child.stderr.on('data', (Data) => Seen.Stderr.push(Data));
  Child.on('exit', (Code, Signal) => Seen.Events.push(['exit', Code, Signal]));
  const Ended = new Promise((Resolve) => {
    Child.on('close', (Code, Signal) => {
      Seen.Events.push(['close', Code, Signal]);
      Resolve(Seen);
    });
    Child.on('error', (Err) => {
      Seen.Events.push(['error', Err.message]);
      Seen.Error = Err;
      Resolve(Seen);
    });
  });
  Seen.ended = () => within(Ended, 'the program to end');
  Seen.out = () => Buffer.concat(Seen.Stdout).toString();
  Seen.err = () => Buffer.concat(Seen.Stderr).toString();
  Seen.running = () => until(() => Seen.out() === 'ready', 'the program to be running');
  return Seen;
}

// A pseudo-terminal that records what it is told. Hung up on, its shell goes,
// as a real one's does: that is what lets the helper finish.
function createFakePty(File, Args, Options) {
  const Pty = {
    File,
    Args,
    Options,
    pid: 4242,
    calls: [],
    data: null,
    exit: null,
    onData: (Listener) => {
      Pty.data = Listener;
    },
    onExit: (Listener) => {
      let Exited = false;
      Pty.exit = (Event) => {
        if (Exited) return;
        Exited = true;
        Listener(Event);
      };
    },
    write: (Data) => Pty.calls.push(['write', Data]),
    resize: (Cols, Rows) => Pty.calls.push(['resize', Cols, Rows]),
    pause: () => Pty.calls.push(['pause']),
    resume: () => Pty.calls.push(['resume']),
    kill: (Signal) => {
      Pty.calls.push(['kill', Signal]);
      setImmediate(() => Pty.exit({ exitCode: 0, signal: 1 }));
    },
  };
  return Pty;
}

// What the helper says first, when it is who it says it is.
const PEER_NONCE = 'ab'.repeat(16);
const hello = (Meeting, Challenge, Overrides = {}) => ({
  T: 'hello',
  Proof: Prove(Meeting.Secret, 'helper', Challenge.Nonce),
  Nonce: PEER_NONCE,
  Version: WIRE_VERSION,
  Elevated: true,
  Pid: 4321,
  ...Overrides,
});

// A broker in a temp folder of its own. By default `Start` runs the real helper
// loop; `Options.Start(Meeting, OnEnded, Harness)` does something else instead.
function createHarness(t, Options = {}) {
  const Temp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-broker-'));
  const Home = path.join(Temp, 'home');
  fs.mkdirSync(Home);
  const Harness = {
    Temp,
    Home,
    // One per start of the helper, in order: where to meet, and the secret.
    Meetings: [],
    // One per helper loop that was run.
    Helpers: [],
    Peers: [],
    Logs: [],
    Cleanups: 0,
  };
  const Releases = new Set();

  // Run the helper's own loop, told where the client is the way the system's
  // copy is told: on standard input, or (Windows) in a file its command line
  // names.
  Harness.startHelper = (Meeting, { Elevated = true, PtyError = null } = {}) => {
    const Helper = { Ptys: [], Log: [], Socket: null, Code: undefined };
    const Stdin = new PassThrough();
    const Argv = ['--administrator-helper'];
    if (!POSIX) {
      const Note = path.join(Temp, `rendezvous-${Harness.Helpers.length}.json`);
      fs.writeFileSync(Note, JSON.stringify(Meeting));
      Argv.push(`--rendezvous=${Note}`);
    }
    Helper.Done = RunHelper({
      Argv,
      Platform: process.platform,
      Env: { ...CHILD_ENV },
      Stdin,
      Identity: { Home, User: null, Shell: '/bin/showtrak-test-shell' },
      SpawnPty: (File, Args, PtyOptions) => {
        if (PtyError) throw new Error(PtyError);
        const Pty = createFakePty(File, Args, PtyOptions);
        Helper.Ptys.push(Pty);
        return Pty;
      },
      Log: (Message) => Helper.Log.push(Message),
      IdleExitMs: Options.HelperIdleMs ?? IDLE_MS,
      IsElevated: async () => {
        // The helper's end of the connection is its own, and the one way to
        // cut it the way the system does when the helper's process is killed
        // is to be handed the socket as it is made: the helper connects right
        // after this question is answered, and nothing else can in between.
        const Connect = net.connect;
        net.connect = function capture(...Arguments) {
          net.connect = Connect;
          Helper.Socket = Connect.apply(this, Arguments);
          return Helper.Socket;
        };
        return Elevated;
      },
    }).then((Code) => {
      Helper.Code = Code;
      return Code;
    });
    Stdin.end(`${JSON.stringify(Meeting)}\n`);
    Harness.Helpers.push(Helper);
    return Helper;
  };

  // Something that connects to the broker and speaks for itself.
  Harness.connectPeer = (Meeting, OnMessage) => {
    const Socket = net.connect(Meeting.Socket);
    const Peer = {
      Socket,
      Received: [],
      Send: (Message) => Socket.write(Encode(Message)),
    };
    Socket.on('error', () => {});
    Socket.on(
      'data',
      CreateReader(
        (Message) => {
          Peer.Received.push(Message);
          OnMessage(Message, Peer);
        },
        () => Socket.destroy()
      )
    );
    Harness.Peers.push(Peer);
    return Peer;
  };

  // A program that runs until `release(Name)`.
  Harness.held = (Name, Finished) => {
    const Release = path.join(Temp, `release-${Name}`);
    Releases.add(Release);
    return program(HELD, Release, ...(Finished ? [Finished] : []));
  };
  Harness.release = (Name) => fs.writeFileSync(path.join(Temp, `release-${Name}`), '');

  Harness.StartFailures = [];
  Harness.Started = 0;
  Harness.Broker = CreateBroker({
    Platform: process.platform,
    TempDirectory: Options.TempDirectory ?? Temp,
    Log: (Message) => Harness.Logs.push(Message),
    Cleanup: () => {
      Harness.Cleanups += 1;
      if (Options.CleanupThrows) throw new Error('the note has gone already');
    },
    ConnectTimeoutMs: Options.ConnectTimeoutMs ?? WAIT_MS,
    // Most tests are about one start: the second try is off unless asked for.
    QuickFailureMs: Options.QuickFailureMs ?? 0,
    OnStartFailed: (Why) => Harness.StartFailures.push(Why),
    OnStarted: () => {
      Harness.Started += 1;
    },
    ...(Options.IdleCloseMs ? { IdleCloseMs: Options.IdleCloseMs } : {}),
    ...(Options.AllowUnelevated ? { AllowUnelevated: Options.AllowUnelevated } : {}),
    Start(Meeting, OnEnded) {
      Harness.Meetings.push(Meeting);
      if (Options.Start) Options.Start(Meeting, OnEnded, Harness);
      else Harness.startHelper(Meeting);
    },
  });

  // An idle helper stops by itself, here within IDLE_MS of having nothing to
  // do. A test that asks for one thing after another keeps a terminal open
  // meanwhile, so the helper it is talking to is still there for the next.
  Harness.keepHelperBusy = async () => {
    await within(Harness.Broker.SpawnPty(shell()).Started, 'a terminal to open');
  };

  // Every helper has to stop by itself once the client has let it go and what
  // it started has ended: nothing is left running, listening or waiting.
  t.after(async () => {
    Harness.Broker.Close();
    for (const Release of Releases) fs.writeFileSync(Release, '');
    for (const Peer of Harness.Peers) Peer.Socket.destroy();
    await within(Promise.all(Harness.Helpers.map((Helper) => Helper.Done)), 'every helper to stop');
    fs.rmSync(Temp, { recursive: true, force: true });
    assert.equal(net.connect, REAL_CONNECT, 'the way to connect is as it was found');
  });

  return Harness;
}

// Where the broker made its socket for one meeting (macOS, Linux).
const socketFolder = (Meeting) => path.dirname(Meeting.Socket);

module.exports = {
  CHILD_ENV,
  IDLE_MS,
  NOT_THE_HELPER,
  PEER_NONCE,
  POSIX,
  STOPPED,
  WAIT_MS,
  createHarness,
  hello,
  program,
  shell,
  socketFolder,
  until,
  watch,
  within,
};
