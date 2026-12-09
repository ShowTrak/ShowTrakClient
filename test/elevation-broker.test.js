const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

// Covers src/Modules/Elevation/broker.ts against the real helper loop
// (helper-process.ts and helper-core.ts), in one process, over a real local
// socket: the client's broker listens, `Start` runs the helper's own loop
// instead of a second copy of the app, and the two meet, prove themselves and
// talk exactly as they do across two processes.
//
// What stands in for the real machine: the helper is told it has administrator
// rights (`IsElevated`), its pseudo-terminals are recording fakes, and the
// programs it starts are node itself, run from its own file with `-e` (never
// through a shell). A few tests put something else at the far end of the
// socket, to see what the broker makes of a stranger.

const ELEVATION = path.join(__dirname, '..', 'dist', 'Modules', 'Elevation');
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

// --- A program, start to finish --------------------------------------------------

test('a program run through the helper reports its start, its output and its end like one started here', async (t) => {
  const { Broker, Helpers, Logs } = createHarness(t);
  const Child = Broker.SpawnPipe(
    program('process.stdout.write("to out"); process.stderr.write("to err"); process.exitCode = 3;')
  );
  // Nothing is known of it until the helper has said so.
  assert.equal(Child.pid, undefined);
  assert.equal(Child.exitCode, null);
  assert.equal(Child.signalCode, null);

  const Seen = await watch(Child).ended();
  assert.equal(Seen.Error, null);
  assert.equal(Seen.out(), 'to out');
  assert.equal(Seen.err(), 'to err');
  assert.ok([...Seen.Stdout, ...Seen.Stderr].every((Data) => Buffer.isBuffer(Data)));
  assert.ok(Number.isInteger(Child.pid) && Child.pid > 0 && Child.pid !== process.pid);
  assert.deepEqual(Seen.Events, [
    ['spawn', Child.pid],
    ['exit', 3, null],
    ['close', 3, null],
  ]);
  assert.equal(Child.exitCode, 3);
  assert.equal(Child.signalCode, null);

  assert.equal(Helpers.length, 1);
  assert.deepEqual(Logs, [`Administrator helper connected (process ${process.pid})`]);
  assert.ok(Helpers[0].Log.includes('Connected to the client'), Helpers[0].Log.join('\n'));
});

test('output arrives byte for byte and in order, however much of it there is', async (t) => {
  const Harness = createHarness(t);
  const { Broker } = Harness;
  // A helper that stops for having nothing to do drops what it has not yet
  // sent. The two minutes it really waits leave any amount of output time to
  // go; the moment it waits here would not, so it is kept from being idle.
  await Harness.keepHelperBusy();
  // Every byte value, none of it text, and more than one message holds.
  const Size = 300 * 1024;
  const Seen = await watch(
    Broker.SpawnPipe(
      program(
        `const Bytes = Buffer.alloc(${Size});
         for (let Index = 0; Index < Bytes.length; Index += 1) Bytes[Index] = (Index * 7) % 256;
         process.stdout.write(Bytes);`
      )
    )
  ).ended();
  const Expected = Buffer.alloc(Size);
  for (let Index = 0; Index < Expected.length; Index += 1) Expected[Index] = (Index * 7) % 256;
  const Received = Buffer.concat(Seen.Stdout);
  assert.equal(Seen.Error, null);
  assert.equal(Received.length, Expected.length);
  assert.ok(Received.equals(Expected), 'the bytes are the ones that were written');
  assert.ok(Seen.Stdout.length > 1, 'it came in pieces');
  assert.deepEqual(Seen.Events.at(-1), ['close', 0, null]);
});

test('the environment and the folder asked for reach the program', async (t) => {
  const { Broker, Temp, Home } = createHarness(t);
  const Folder = path.join(Temp, 'show files');
  fs.mkdirSync(Folder);
  const Report =
    'process.stdout.write(JSON.stringify({ Cwd: process.cwd(), Cue: process.env.SHOWTRAK_TEST_CUE, Elevated: process.env.SHOWTRAK_ELEVATED }));';
  const report = async (Request) =>
    JSON.parse((await watch(Broker.SpawnPipe(Request)).ended()).out());

  const [Named, Unnamed] = await Promise.all([
    report({ ...program(Report), Cwd: Folder, Env: { ...CHILD_ENV, SHOWTRAK_TEST_CUE: 'go 12' } }),
    report(program(Report)),
  ]);
  assert.equal(fs.realpathSync(Named.Cwd), fs.realpathSync(Folder));
  assert.equal(Named.Cue, 'go 12');
  // Told by the helper, whatever the client asked for: it runs as administrator.
  assert.equal(Named.Elevated, '1');
  // No folder named: the home of the account the helper runs as.
  assert.equal(fs.realpathSync(Unnamed.Cwd), fs.realpathSync(Home));
  assert.equal(Unnamed.Cue, undefined);
});

test('a program that does not exist fails to start, and that is all that is heard of it', async (t) => {
  const { Broker, Temp } = createHarness(t);
  const Missing = watch(
    Broker.SpawnPipe({
      File: path.join(Temp, 'no-such-program'),
      Args: [],
      Cwd: null,
      Env: { ...CHILD_ENV },
    })
  );
  // Asked for at the same moment, and still running long after the helper has
  // said everything it will about the one that never started.
  const Real = watch(Broker.SpawnPipe(program('setTimeout(() => {}, 50);')));
  const [Failed, Ran] = await Promise.all([Missing.ended(), Real.ended()]);

  assert.match(Failed.Error.message, /ENOENT/);
  assert.deepEqual(
    Failed.Events.map((Event) => Event[0]),
    ['error']
  );
  assert.equal(Missing.Child.pid, undefined);
  assert.equal(Missing.Child.kill(), false);
  assert.deepEqual(Ran.Events.at(-1), ['close', 0, null]);
});

// --- Stopping a program ----------------------------------------------------------

test('a program asked to stop before the helper had it is never started', async (t) => {
  // Stopped while the helper itself was still starting (a timeout, the app
  // quitting): whoever asked has been told it is over. It must not then begin,
  // as administrator, with nobody waiting for it.
  let Helper = null;
  const { Broker } = createHarness(t, {
    Start: (Meeting, _OnEnded, Harness) => {
      Helper = Harness.connectPeer(Meeting, (Message, Peer) => {
        if (Message.T === 'challenge') Peer.Send(hello(Meeting, Message));
        if (Message.T === 'spawn') Peer.Send({ T: 'started', ID: Message.ID, Pid: 777 });
      });
    },
  });
  const Default = Broker.SpawnPipe(program('process.stdout.write("ran")'));
  const Named = Broker.SpawnPipe(program('process.stdout.write("ran")'));
  assert.equal(Default.kill(), true);
  assert.equal(Named.kill('SIGKILL'), true);
  // Already over: there is nothing left to stop.
  assert.equal(Default.kill(), false);

  const [First, Second] = await Promise.all([watch(Default).ended(), watch(Named).ended()]);
  assert.deepEqual(First.Events, [
    ['exit', null, 'SIGTERM'],
    ['close', null, 'SIGTERM'],
  ]);
  assert.deepEqual(Second.Events, [
    ['exit', null, 'SIGKILL'],
    ['close', null, 'SIGKILL'],
  ]);
  assert.equal(Default.exitCode, null);
  assert.equal(Default.signalCode, 'SIGTERM');
  assert.equal(Named.signalCode, 'SIGKILL');

  // The helper that was being started for them connects, and is asked nothing
  // of them: what is asked next is the first thing it hears.
  const After = await watch(Broker.SpawnPipe(program('process.stdout.write("after")'))).Child;
  await until(() => Helper.Received.some((Message) => Message.T === 'spawn'), 'the next request');
  const Asked = Helper.Received.filter((Message) => Message.T === 'spawn' || Message.T === 'kill');
  assert.equal(Asked.length, 1);
  assert.deepEqual(Asked[0].Args.at(-1), 'process.stdout.write("after")');
  assert.equal(After.signalCode, null);
});

test('a running program is stopped when asked, and there is nothing to stop once it has ended', async (t) => {
  const { Broker, held } = createHarness(t);
  const Default = watch(Broker.SpawnPipe(held('default')));
  const Named = watch(Broker.SpawnPipe(held('named')));
  await Promise.all([Default.running(), Named.running()]);

  assert.equal(Default.Child.kill(), true);
  assert.equal(Named.Child.kill('SIGKILL'), true);
  await Promise.all([Default.ended(), Named.ended()]);
  assert.deepEqual(Default.Events.slice(-2), [
    ['exit', null, 'SIGTERM'],
    ['close', null, 'SIGTERM'],
  ]);
  assert.deepEqual(Named.Events.slice(-2), [
    ['exit', null, 'SIGKILL'],
    ['close', null, 'SIGKILL'],
  ]);
  assert.equal(Default.Child.kill(), false);
  assert.equal(Named.Child.kill('SIGKILL'), false);
});

// --- Who is at the other end -------------------------------------------------------

test('a helper that says it has no administrator rights is refused', async (t) => {
  for (const AllowUnelevated of [undefined, () => false]) {
    const { Broker, Helpers, Meetings } = createHarness(t, {
      AllowUnelevated,
      Start: (Meeting, _OnEnded, Harness) => Harness.startHelper(Meeting, { Elevated: false }),
    });
    const Program = watch(Broker.SpawnPipe(program('process.stdout.write("ran")')));
    const Terminal = Broker.SpawnPty(shell());

    const Seen = await Program.ended();
    assert.equal(
      Seen.Error.message,
      'The administrator helper started without administrator rights'
    );
    assert.deepEqual(Seen.Events, [['error', Seen.Error.message]]);
    await assert.rejects(Terminal.Started, /started without administrator rights/);
    assert.equal(Broker.IsConnected(), false);
    assert.equal(Meetings.length, 1, 'both were waiting on the same helper');

    // It is not kept: with the connection gone, it stops, having started nothing.
    assert.equal(await within(Helpers[0].Done, 'the refused helper to stop'), 2);
    assert.deepEqual(Helpers[0].Ptys, []);
  }
});

test('trying things out from source, a helper without administrator rights is used anyway', async (t) => {
  const { Broker, Helpers } = createHarness(t, {
    AllowUnelevated: () => true,
    Start: (Meeting, _OnEnded, Harness) => Harness.startHelper(Meeting, { Elevated: false }),
  });
  const Seen = await watch(Broker.SpawnPipe(program('process.stdout.write("ran")'))).ended();
  assert.equal(Seen.out(), 'ran');
  assert.deepEqual(Seen.Events.at(-1), ['close', 0, null]);
  assert.ok(
    Helpers[0].Log.includes('Connected to the client (without administrator rights)'),
    Helpers[0].Log.join('\n')
  );
});

test('the client proves itself to the helper before asking anything, and asks in the words agreed', async (t) => {
  let Helper = null;
  const { Broker, Meetings, Logs } = createHarness(t, {
    Start: (Meeting, _OnEnded, Harness) => {
      Helper = Harness.connectPeer(Meeting, (Message, Peer) => {
        if (Message.T === 'challenge') Peer.Send(hello(Meeting, Message));
        if (Message.T === 'spawn' && Message.Kind === 'pipe') {
          const { ID } = Message;
          Peer.Send({ T: 'started', ID, Pid: 777 });
          Peer.Send({ T: 'data', ID, S: 'o', D: Buffer.from('out').toString('base64') });
          Peer.Send({ T: 'data', ID, S: 'e', D: Buffer.from('err').toString('base64') });
          // For some other program: nobody's.
          Peer.Send({ T: 'data', ID: ID + 100, S: 'o', D: Buffer.from('lost').toString('base64') });
          Peer.Send({ T: 'exit', ID, Code: null, Signal: 'SIGINT' });
          Peer.Send({ T: 'close', ID, Code: null, Signal: 'SIGINT' });
        }
        if (Message.T === 'spawn' && Message.Kind === 'pty') {
          Peer.Send({ T: 'started', ID: Message.ID, Pid: 778 });
        }
      });
    },
  });
  const Child = Broker.SpawnPipe({
    File: '/usr/local/bin/reset-desk',
    Args: ['--scene', 'Act 2'],
    Cwd: '/srv/show',
    Env: { CUE: '12' },
  });
  const Terminal = Broker.SpawnPty(shell({ Cols: 132, Rows: 43 }));
  const Seen = await watch(Child).ended();
  await within(Terminal.Started, 'the terminal to start');

  const [Challenge, Welcome, Spawn, SpawnTerminal] = Helper.Received;
  assert.deepEqual(Object.keys(Challenge).sort(), ['Nonce', 'T', 'Version']);
  assert.equal(Challenge.T, 'challenge');
  assert.equal(Challenge.Version, WIRE_VERSION);
  assert.match(Challenge.Nonce, /^[0-9a-f]{32}$/);
  // Its answer to the helper's own challenge, which only the client that made
  // the secret can give.
  assert.deepEqual(Welcome, {
    T: 'welcome',
    Proof: Prove(Meetings[0].Secret, 'client', PEER_NONCE),
  });
  assert.deepEqual(Spawn, {
    T: 'spawn',
    ID: Spawn.ID,
    Kind: 'pipe',
    File: '/usr/local/bin/reset-desk',
    Args: ['--scene', 'Act 2'],
    Cwd: '/srv/show',
    Env: { CUE: '12' },
  });
  assert.deepEqual(SpawnTerminal, {
    T: 'spawn',
    ID: SpawnTerminal.ID,
    Kind: 'pty',
    File: null,
    Args: [],
    Cwd: null,
    Env: { TERM: 'xterm-256color' },
    Cols: 132,
    Rows: 43,
  });
  assert.ok(Number.isInteger(Spawn.ID) && Number.isInteger(SpawnTerminal.ID));
  assert.notEqual(Spawn.ID, SpawnTerminal.ID);

  assert.equal(Child.pid, 777);
  assert.equal(Seen.out(), 'out');
  assert.equal(Seen.err(), 'err');
  assert.deepEqual(Seen.Events, [
    ['spawn', 777],
    ['exit', null, 'SIGINT'],
    ['close', null, 'SIGINT'],
  ]);
  assert.equal(Child.signalCode, 'SIGINT');
  assert.deepEqual(Logs, ['Administrator helper connected (process 4321)']);
});

test('whatever connects without the proof is refused, and is told nothing', async (t) => {
  const Strangers = {
    'a proof made without the secret': (Meeting, Challenge) =>
      hello(Meeting, Challenge, { Proof: Prove('0'.repeat(64), 'helper', Challenge.Nonce) }),
    "the client's own kind of proof, played back": (Meeting, Challenge) =>
      hello(Meeting, Challenge, { Proof: Prove(Meeting.Secret, 'client', Challenge.Nonce) }),
    'a proof for some other challenge': (Meeting, Challenge) =>
      hello(Meeting, Challenge, { Proof: Prove(Meeting.Secret, 'helper', 'cd'.repeat(16)) }),
    'no proof at all': (Meeting, Challenge) => hello(Meeting, Challenge, { Proof: 42 }),
    'the right proof from a helper of another version': (Meeting, Challenge) =>
      hello(Meeting, Challenge, { Version: WIRE_VERSION + 1 }),
    'the right proof with no challenge of its own': (Meeting, Challenge) =>
      hello(Meeting, Challenge, { Nonce: 7 }),
    'something other than a greeting': () => ({ T: 'started', ID: 1, Pid: 1 }),
  };
  for (const [Name, Reply] of Object.entries(Strangers)) {
    let Stranger = null;
    const { Broker } = createHarness(t, {
      Start: (Meeting, _OnEnded, Harness) => {
        Stranger = Harness.connectPeer(Meeting, (Message, Peer) => {
          if (Message.T === 'challenge') Peer.Send(Reply(Meeting, Message));
        });
      },
    });
    const Program = watch(Broker.SpawnPipe(program('process.stdout.write("ran")')));
    const Terminal = Broker.SpawnPty(shell());

    const Seen = await Program.ended();
    assert.equal(Seen.Error?.message, NOT_THE_HELPER, Name);
    assert.deepEqual(Seen.Events, [['error', NOT_THE_HELPER]], Name);
    await assert.rejects(Terminal.Started, { message: NOT_THE_HELPER }, Name);
    assert.equal(Broker.IsConnected(), false, Name);

    // Shown the door, having been sent the challenge and nothing more.
    await until(() => Stranger.Socket.destroyed, `the connection to close (${Name})`);
    assert.deepEqual(
      Stranger.Received.map((Message) => Message.T),
      ['challenge'],
      Name
    );
  }
});

test('whatever connects first is the only thing listened to: the helper behind it is turned away', async (t) => {
  let Stranger = null;
  const { Broker, Helpers } = createHarness(t, {
    Start: (Meeting, _OnEnded, Harness) => {
      Stranger = Harness.connectPeer(Meeting, (Message, Peer) => {
        if (Message.T !== 'challenge') return;
        // The stranger has the broker's attention. The real helper arrives now,
        // finds no welcome and gives up; only then does the stranger answer.
        const Real = Harness.startHelper(Meeting);
        Real.Done.then(() => Peer.Send(hello(Meeting, Message, { Proof: 'ff'.repeat(32) })));
      });
    },
  });
  const Seen = await watch(Broker.SpawnPipe(program('process.stdout.write("ran")'))).ended();
  assert.equal(Seen.Error?.message, NOT_THE_HELPER);
  assert.equal(Broker.IsConnected(), false);
  // The real helper was never challenged, let alone welcomed: it gave up.
  assert.equal(Helpers[0].Code, 2);
  assert.equal(Helpers[0].Log.includes('Connected to the client'), false);
  assert.deepEqual(
    Stranger.Received.map((Message) => Message.T),
    ['challenge']
  );
});

test('a connection that says something unreadable, or nothing, fails the start', async (t) => {
  const CLOSED = 'The administrator helper closed the connection';

  const Garbled = createHarness(t, {
    Start: (Meeting, _OnEnded, Harness) => {
      Harness.connectPeer(Meeting, () => {}).Socket.write('GET / HTTP/1.1\r\n\r\n');
    },
  });
  const First = await watch(Garbled.Broker.SpawnPipe(program(''))).ended();
  assert.equal(First.Error?.message, CLOSED);
  assert.deepEqual(Garbled.Logs, ['Administrator helper sent a line that is not JSON; closing']);

  const Silent = createHarness(t, {
    Start: (Meeting, _OnEnded, Harness) => {
      Harness.connectPeer(Meeting, (Message, Peer) => {
        if (Message.T === 'challenge') Peer.Socket.end();
      });
    },
  });
  const Second = await watch(Silent.Broker.SpawnPipe(program(''))).ended();
  assert.equal(Second.Error?.message, CLOSED);
  assert.equal(Silent.Broker.IsConnected(), false);
});

// --- A helper that cannot be started -----------------------------------------------

test('a helper that could not be started fails what was waiting for it, with the reason', async (t) => {
  const WHY = 'sudo wants a password for it: the administrator helper is not installed';
  const Starts = {
    'said at once': (_Meeting, OnEnded) => OnEnded(WHY),
    'said a moment later': (_Meeting, OnEnded) => setImmediate(() => OnEnded(WHY)),
  };
  for (const [Name, Start] of Object.entries(Starts)) {
    const { Broker, Meetings } = createHarness(t, { Start });
    const Program = watch(Broker.SpawnPipe(program('process.stdout.write("ran")')));
    const Terminal = Broker.SpawnPty(shell());

    const Seen = await Program.ended();
    const Expected = `The administrator helper could not be started: ${WHY}`;
    assert.equal(Seen.Error?.message, Expected, Name);
    assert.deepEqual(Seen.Events, [['error', Expected]], Name);
    await assert.rejects(Terminal.Started, { message: Expected }, Name);
    assert.equal(Broker.IsConnected(), false, Name);
    assert.equal(Meetings.length, 1, Name);
    // Nothing of a terminal that never opened, and nothing breaks for asking.
    Terminal.write('whoami\r');
    Terminal.resize(80, 24);
    Terminal.kill();
    assert.equal(Program.Child.kill(), false);
  }
});

test('a start that fails at once is tried once more before anybody is told', async (t) => {
  // The first try is refused; the second starts a real helper.
  let Tries = 0;
  const Harness = createHarness(t, {
    QuickFailureMs: 60_000,
    Start: (Meeting, OnEnded, Inner) => {
      Tries += 1;
      if (Tries === 1) OnEnded('the task is still marked as running');
      else Inner.startHelper(Meeting);
    },
  });
  const Program = watch(Harness.Broker.SpawnPipe(program('process.stdout.write("ran")')));
  const Seen = await Program.ended();
  assert.equal(Seen.Error, null);
  assert.equal(Seen.out(), 'ran');
  assert.equal(Harness.Meetings.length, 2);
  // Each try has a meeting place and a secret of its own.
  assert.notEqual(Harness.Meetings[0].Secret, Harness.Meetings[1].Secret);
  assert.deepEqual(Harness.StartFailures, []);
  assert.equal(Harness.Started, 1);
  assert.ok(Harness.Logs.some((Line) => Line.endsWith('; trying once more')));
});

test('a helper that will not start twice running is reported once, whoever was waiting', async (t) => {
  const Harness = createHarness(t, {
    QuickFailureMs: 60_000,
    Start: (_Meeting, OnEnded) => OnEnded('sudo wants a password'),
  });
  const Expected = 'The administrator helper could not be started: sudo wants a password';
  const Program = watch(Harness.Broker.SpawnPipe(program('process.stdout.write("ran")')));
  const Terminal = Harness.Broker.SpawnPty(shell());
  const Seen = await Program.ended();
  assert.equal(Seen.Error?.message, Expected);
  await assert.rejects(Terminal.Started, { message: Expected });
  assert.equal(Harness.Meetings.length, 2);
  assert.deepEqual(Harness.StartFailures, [Expected]);
  assert.equal(Harness.Started, 0);

  // Asked to start with nothing to do: the same answer, and told again.
  await assert.rejects(Harness.Broker.Try(), { message: Expected });
  assert.deepEqual(Harness.StartFailures, [Expected, Expected]);
});

test('started with nothing to do, the helper is there for what comes next', async (t) => {
  const Harness = createHarness(t);
  await Harness.Broker.Try();
  assert.equal(Harness.Broker.IsConnected(), true);
  assert.equal(Harness.Started, 1);
  const Seen = await watch(
    Harness.Broker.SpawnPipe(program('process.stdout.write("ran")'))
  ).ended();
  assert.equal(Seen.out(), 'ran');
  assert.equal(Harness.Meetings.length, 1);
});

test('a start that throws fails what was waiting for it the same way', async (t) => {
  const Throws = [
    [new Error('spawn EACCES'), 'The administrator helper could not be started: spawn EACCES'],
    ['no sudo here', 'The administrator helper could not be started: no sudo here'],
  ];
  for (const [Thrown, Expected] of Throws) {
    const { Broker } = createHarness(t, {
      Start: () => {
        throw Thrown;
      },
    });
    const Program = watch(Broker.SpawnPipe(program('process.stdout.write("ran")')));
    const Terminal = Broker.SpawnPty(shell());
    assert.equal((await Program.ended()).Error?.message, Expected);
    await assert.rejects(Terminal.Started, { message: Expected });
  }
});

test('what started the helper ending after it has connected is not a failure', async (t) => {
  let StarterEnded = null;
  const { Broker, held, release } = createHarness(t, {
    Start: (Meeting, OnEnded, Harness) => {
      StarterEnded = OnEnded;
      Harness.startHelper(Meeting);
    },
  });
  const Program = watch(Broker.SpawnPipe(held('show')));
  await Program.running();
  // sudo, or the task, has done its part and gone: the helper carries on.
  StarterEnded('it ended with code 0');
  assert.equal(Broker.IsConnected(), true);
  release('show');
  const Seen = await Program.ended();
  assert.equal(Seen.Error, null);
  assert.deepEqual(Seen.Events.at(-1), ['close', 0, null]);
});

test('a helper that never connects is given up on, and the next thing asked for starts another', async (t) => {
  const TIMED_OUT = 'The administrator helper did not start in time';
  const { Broker, Meetings } = createHarness(t, {
    ConnectTimeoutMs: 40,
    // The first start comes to nothing. The second connects and then says
    // nothing, which is no better.
    Start: (Meeting, _OnEnded, Harness) => {
      if (Harness.Meetings.length === 2) Harness.connectPeer(Meeting, () => {});
    },
  });
  const Began = Date.now();
  const Program = watch(Broker.SpawnPipe(program('process.stdout.write("ran")')));
  const Terminal = Broker.SpawnPty(shell());
  assert.equal((await Program.ended()).Error?.message, TIMED_OUT);
  await assert.rejects(Terminal.Started, { message: TIMED_OUT });
  assert.ok(Date.now() - Began >= 30, 'it was given its time');
  assert.equal(Broker.IsConnected(), false);

  const Again = await watch(Broker.SpawnPipe(program('process.stdout.write("ran")'))).ended();
  assert.equal(Again.Error?.message, TIMED_OUT);
  assert.equal(Meetings.length, 2);
  // A new place to meet and a new secret each time: neither is used twice.
  assert.notEqual(Meetings[0].Socket, Meetings[1].Socket);
  assert.notEqual(Meetings[0].Secret, Meetings[1].Secret);
  for (const Meeting of Meetings) assert.match(Meeting.Secret, /^[0-9a-f]{64}$/);
});

test(
  'a socket that cannot be made fails what asked for the helper, without starting one',
  { skip: POSIX ? false : 'Windows meets on a named pipe, which needs no folder' },
  async (t) => {
    const Harness = createHarness(t, { TempDirectory: path.join(os.tmpdir(), 'st-broker-gone') });
    const Program = watch(Harness.Broker.SpawnPipe(program('process.stdout.write("ran")')));
    const Terminal = Harness.Broker.SpawnPty(shell());
    assert.match((await Program.ended()).Error?.message, /ENOENT/);
    await assert.rejects(Terminal.Started, /ENOENT/);
    assert.equal(Harness.Meetings.length, 0);
  }
);

// --- One helper for everything -----------------------------------------------------

test('things asked for at the same moment share one start of the helper, and so does what follows', async (t) => {
  const { Broker, Meetings, Helpers } = createHarness(t);
  const First = watch(Broker.SpawnPipe(program('process.stdout.write("first")')));
  const Second = watch(Broker.SpawnPipe(program('process.stderr.write("second")')));
  const Terminal = Broker.SpawnPty(shell());
  assert.equal(Broker.IsConnected(), false);

  await Promise.all([First.ended(), Second.ended(), within(Terminal.Started, 'the terminal')]);
  // Each hears of its own program only.
  assert.deepEqual([First.out(), First.err()], ['first', '']);
  assert.deepEqual([Second.out(), Second.err()], ['', 'second']);
  assert.notEqual(First.Child.pid, Second.Child.pid);
  assert.equal(Meetings.length, 1);
  assert.equal(Helpers.length, 1);
  assert.equal(Broker.IsConnected(), true);

  // The terminal is still open, so the helper is still there: no second start.
  const Third = await watch(Broker.SpawnPipe(program('process.stdout.write("third")'))).ended();
  assert.equal(Third.out(), 'third');
  assert.equal(Meetings.length, 1);
  assert.equal(Helpers[0].Ptys.length, 1);
});

test('the place to meet is a socket only this account can reach, and is gone once the helper has connected', async (t) => {
  const During = [];
  const { Broker, Meetings, Temp, held, release } = createHarness(t, {
    Start: (Meeting, _OnEnded, Harness) => {
      if (POSIX) {
        const Folder = socketFolder(Meeting);
        During.push({
          Mode: fs.statSync(Folder).mode & 0o777,
          IsSocket: fs.statSync(Meeting.Socket).isSocket(),
          Cleanups: Harness.Cleanups,
        });
      }
      Harness.startHelper(Meeting);
    },
  });
  const Program = watch(Broker.SpawnPipe(held('show')));
  await Program.running();

  if (POSIX) {
    const Folder = socketFolder(Meetings[0]);
    assert.equal(path.dirname(Folder), Temp);
    assert.match(path.basename(Folder), /^st-helper-/);
    assert.equal(path.basename(Meetings[0].Socket), 's');
    // Nobody else can enter the folder, so nobody else can reach the socket.
    assert.deepEqual(During, [{ Mode: 0o700, IsSocket: true, Cleanups: 0 }]);
    await until(() => !fs.existsSync(Folder), 'the socket folder to be removed');
  } else {
    assert.match(Meetings[0].Socket, /^\\\\\.\\pipe\\showtrak-client-helper-[0-9a-f]{32}$/);
  }

  // The connection outlives the name it was made under.
  release('show');
  assert.deepEqual((await Program.ended()).Events.at(-1), ['close', 0, null]);
});

test('what the start left for the helper is cleared away once per start, whether or not it worked', async (t) => {
  const Worked = createHarness(t);
  await watch(Worked.Broker.SpawnPipe(program('process.stdout.write("ran")'))).ended();
  assert.equal(Worked.Cleanups, 1);

  const Failed = createHarness(t, {
    Start: (_Meeting, OnEnded) => OnEnded('it ended with code 1'),
  });
  await watch(Failed.Broker.SpawnPipe(program(''))).ended();
  await watch(Failed.Broker.SpawnPipe(program(''))).ended();
  assert.equal(Failed.Cleanups, 2);
  assert.equal(Failed.Meetings.length, 2);
  if (POSIX) {
    for (const Meeting of Failed.Meetings) {
      await until(() => !fs.existsSync(socketFolder(Meeting)), 'the socket folder to be removed');
    }
  }

  // Clearing away that fails is nobody's problem: the helper is connected.
  const Throwing = createHarness(t, { CleanupThrows: true });
  const Seen = await watch(
    Throwing.Broker.SpawnPipe(program('process.stdout.write("ran")'))
  ).ended();
  assert.equal(Seen.out(), 'ran');
  assert.equal(Throwing.Cleanups, 1);
});

// --- A terminal --------------------------------------------------------------------

test('a terminal opens in the helper as it was asked for', async (t) => {
  const { Broker, Helpers, Temp, Home } = createHarness(t);
  const Named = Broker.SpawnPty({
    File: '/bin/zsh',
    Args: ['-l'],
    Cwd: Temp,
    Env: { TERM: 'xterm-256color', SHOWTRAK_TEST_CUE: 'go 12' },
    Cols: 132,
    Rows: 43,
  });
  const Own = Broker.SpawnPty(shell());
  assert.equal(await within(Named.Started, 'the named shell to start'), undefined);
  await within(Own.Started, 'the login shell to start');

  const [First, Second] = Helpers[0].Ptys;
  assert.equal(First.File, '/bin/zsh');
  assert.deepEqual(First.Args, ['-l']);
  assert.equal(First.Options.cols, 132);
  assert.equal(First.Options.rows, 43);
  assert.equal(First.Options.cwd, Temp);
  assert.equal(First.Options.env.SHOWTRAK_TEST_CUE, 'go 12');
  // No program named: the login shell of the account the helper runs as, in
  // its home folder.
  assert.equal(Second.File, '/bin/showtrak-test-shell');
  assert.equal(Second.Options.cols, 100);
  assert.equal(Second.Options.rows, 30);
  assert.equal(Second.Options.cwd, Home);
});

test('what a terminal prints, and its end, are kept until somebody is listening', async (t) => {
  const Harness = createHarness(t);
  const { Broker, Helpers } = Harness;
  await Harness.keepHelperBusy();
  const Terminal = Broker.SpawnPty(shell());
  await within(Terminal.Started, 'the terminal to start');
  const Shell = Helpers[0].Ptys.at(-1);

  Shell.data('Last login: Wed Dec  9 on ttys004\r\n');
  Shell.data('root# ');
  Shell.exit({ exitCode: 3, signal: 0 });
  // Asked after those were sent and answered after them: by the time this one
  // has started, all of that has arrived.
  await Harness.keepHelperBusy();

  const Printed = [];
  const Ends = [];
  Terminal.onData((Data) => Printed.push(Data));
  Terminal.onExit((Event) => Ends.push(Event));
  assert.deepEqual(Printed, ['Last login: Wed Dec  9 on ttys004\r\nroot# ']);
  assert.deepEqual(Ends, [{ exitCode: 3 }]);

  // Handed over once: whoever listens next is not told it again.
  const Later = [];
  Terminal.onData((Data) => Later.push(Data));
  assert.deepEqual(Later, []);
});

test('typing, resizing, holding and hanging up all reach the terminal in the helper', async (t) => {
  const { Broker, Helpers } = createHarness(t);
  const Terminal = Broker.SpawnPty(shell());
  const Printed = [];
  const Ends = [];
  Terminal.onData((Data) => Printed.push(Data));
  Terminal.onExit((Event) => Ends.push(Event));
  await within(Terminal.Started, 'the terminal to start');
  const Shell = Helpers[0].Ptys[0];
  assert.deepEqual(Shell.calls, []);

  Shell.data('root# ');
  Terminal.write('whoami\r');
  Terminal.resize(132, 43);
  Terminal.pause();
  Terminal.resume();
  Terminal.kill('SIGHUP');
  // The shell goes when it is hung up on, with the signal that ended it.
  await until(() => Ends.length > 0, 'the terminal to end');

  assert.deepEqual(Shell.calls, [
    ['write', 'whoami\r'],
    ['resize', 132, 43],
    ['pause'],
    ['resume'],
    // A Windows pseudo-terminal takes no signals: it is simply closed.
    ['kill', POSIX ? 'SIGHUP' : undefined],
  ]);
  assert.deepEqual(Printed, ['root# ']);
  assert.deepEqual(Ends, [{ exitCode: 0, signal: 1 }]);
});

test('a terminal the helper cannot open fails to start, with the reason', async (t) => {
  const { Broker, Helpers } = createHarness(t, {
    Start: (Meeting, _OnEnded, Harness) =>
      Harness.startHelper(Meeting, { PtyError: 'forkpty(3) failed.' }),
  });
  const Terminal = Broker.SpawnPty(shell());
  const Ends = [];
  Terminal.onExit((Event) => Ends.push(Event));
  await assert.rejects(Terminal.Started, { message: 'forkpty(3) failed.' });
  // It never ran, so it never ended; and nothing breaks for asking.
  Terminal.write('whoami\r');
  Terminal.kill();
  assert.deepEqual(Ends, []);
  assert.deepEqual(Helpers[0].Ptys, []);
});

// --- The helper going away, and being let go ----------------------------------------

test('a helper that goes away mid-run ends what it was running, as far as the client can tell', async (t) => {
  const { Broker, Helpers, Meetings, Logs, held, release } = createHarness(t);
  const Program = watch(Broker.SpawnPipe(held('show')));
  const Terminal = Broker.SpawnPty(shell());
  const Ends = [];
  Terminal.onExit((Event) => Ends.push(Event));
  await Promise.all([Program.running(), within(Terminal.Started, 'the terminal to start')]);
  assert.equal(Broker.IsConnected(), true);

  // As when the helper's process is killed: its end of the connection closes.
  Helpers[0].Socket.destroy();

  const Seen = await Program.ended();
  assert.equal(Seen.Error?.message, STOPPED);
  assert.deepEqual(Seen.Events.at(-1), ['error', STOPPED]);
  assert.deepEqual(Ends, [{ exitCode: 1 }]);
  assert.equal(Broker.IsConnected(), false);
  assert.equal(Logs.at(-1), 'Administrator helper disconnected');
  // It can no longer be reached to be told anything.
  assert.equal(Program.Child.kill(), false);

  // In the helper (here it is still running: only its connection was cut) the
  // terminal is hung up on, and the program is left to finish.
  await until(() => Helpers[0].Ptys[0].calls.length === 2, 'the terminal to be hung up on');
  assert.deepEqual(Helpers[0].Ptys[0].calls, [['resume'], ['kill', undefined]]);
  assert.equal(Helpers[0].Code, undefined, 'still there while its program runs');

  // The next thing asked for gets a helper of its own.
  const Next = await watch(Broker.SpawnPipe(program('process.stdout.write("next")'))).ended();
  assert.equal(Next.out(), 'next');
  assert.equal(Meetings.length, 2);
  assert.equal(Helpers.length, 2);

  release('show');
  assert.equal(await within(Helpers[0].Done, 'the first helper to stop'), 0);
});

test('a terminal that was still starting when the helper went away fails to start', async (t) => {
  const { Broker } = createHarness(t, {
    Start: (Meeting, _OnEnded, Harness) => {
      Harness.connectPeer(Meeting, (Message, Peer) => {
        if (Message.T === 'challenge') Peer.Send(hello(Meeting, Message));
        // Asked for a terminal, it goes without a word.
        if (Message.T === 'spawn') Peer.Socket.destroy();
      });
    },
  });
  const Terminal = Broker.SpawnPty(shell());
  const Ends = [];
  Terminal.onExit((Event) => Ends.push(Event));
  await assert.rejects(Terminal.Started, { message: STOPPED });
  assert.deepEqual(Ends, [], 'it never ran, so it never ended');
  assert.equal(Broker.IsConnected(), false);
});

test('letting the helper go leaves what it is running to finish, and the next thing asked for starts another', async (t) => {
  const { Broker, Helpers, Meetings, Temp, held, release } = createHarness(t);
  const Finished = path.join(Temp, 'finished');
  const Program = watch(Broker.SpawnPipe(held('show', Finished)));
  await Program.running();
  assert.equal(Broker.IsConnected(), true);

  Broker.Close();
  assert.equal(Broker.IsConnected(), false);
  Broker.Close();

  // Used for nothing new: this gets a helper of its own, start to finish.
  const Next = await watch(Broker.SpawnPipe(program('process.stdout.write("next")'))).ended();
  assert.equal(Next.out(), 'next');
  assert.deepEqual(Next.Events.at(-1), ['close', 0, null]);
  assert.equal(Meetings.length, 2);
  assert.equal(Helpers.length, 2);

  // All that time the first helper has had no client, and is still there:
  // the program it started has not finished.
  assert.equal(Helpers[0].Code, undefined);
  assert.equal(fs.existsSync(Finished), false);

  release('show');
  assert.equal(await within(Helpers[0].Done, 'the first helper to stop'), 0);
  assert.equal(fs.readFileSync(Finished, 'utf8'), 'finished', 'it ran to its own end');
  assert.equal(Helpers[0].Log.at(-1), 'Stopping: the client has gone and nothing is left running');
});

test('what was said before the helper was let go still reaches it', async (t) => {
  const { Broker, Helpers, Temp, held } = createHarness(t);
  const Finished = path.join(Temp, 'finished');
  const Program = watch(Broker.SpawnPipe(held('show', Finished)));
  await Program.running();

  assert.equal(Program.Child.kill(), true);
  Broker.Close();

  // Nobody releases the program: the helper can only stop because it was killed.
  assert.equal(await within(Helpers[0].Done, 'the helper to stop'), 0);
  assert.equal(fs.existsSync(Finished), false);
});

test('a helper with nothing to do stops by itself, but never while something is running', async (t) => {
  const { Broker, Helpers, Meetings } = createHarness(t);
  // Runs for several times as long as an idle helper waits.
  const Slow = await watch(
    Broker.SpawnPipe(program(`setTimeout(() => process.stdout.write("done"), ${IDLE_MS * 6});`))
  ).ended();
  assert.equal(Slow.out(), 'done');
  assert.deepEqual(Slow.Events.at(-1), ['close', 0, null]);

  // Nobody lets it go, and nothing asks it to stop.
  assert.equal(await within(Helpers[0].Done, 'the idle helper to stop'), 0);
  assert.equal(Helpers[0].Log.at(-1), 'Stopping: nothing to do');
  await until(() => !Broker.IsConnected(), 'the client to notice');

  // Needed again, it is started again.
  const Again = await watch(Broker.SpawnPipe(program('process.stdout.write("again")'))).ended();
  assert.equal(Again.out(), 'again');
  assert.equal(Meetings.length, 2);
});

test(
  'a temporary folder too deep for a socket does not stop the helper being started',
  { skip: !POSIX },
  async (t) => {
    // A socket's whole path can be about a hundred characters. This account's
    // temporary folder can be longer than that by itself.
    const Deep = path.join(os.tmpdir(), 'st-deep-' + 'x'.repeat(110));
    fs.mkdirSync(Deep, { recursive: true });
    t.after(() => fs.rmSync(Deep, { recursive: true, force: true }));
    const { Broker, Meetings } = createHarness(t, { TempDirectory: Deep });
    const Ran = await watch(Broker.SpawnPipe(program('process.stdout.write("ran")'))).ended();
    assert.equal(Ran.out(), 'ran');
    // Somewhere short instead, and still a folder nobody else can enter.
    const Folder = socketFolder(Meetings[0]);
    assert.ok(Meetings[0].Socket.length < 100, Meetings[0].Socket);
    assert.equal(path.dirname(Folder), '/tmp');
    assert.deepEqual(fs.readdirSync(Deep), [], 'nothing was left in the folder that was too deep');
  }
);

// --- Letting an idle helper go ------------------------------------------------------
// The client decides: it knows what it is about to ask. A helper that left by
// itself could do so just as a request was on its way to it; its own limit is
// the longer one, for a client that has stopped paying attention.

test('the client lets a helper with nothing to do go, and starts another when one is needed', async (t) => {
  const { Broker, Helpers, Meetings, Logs } = createHarness(t, {
    IdleCloseMs: IDLE_MS,
    // The helper's own limit is far away: if it stops, the client let it go.
    HelperIdleMs: WAIT_MS * 3,
  });
  // Runs for several times as long as an idle helper is kept.
  const Slow = await watch(
    Broker.SpawnPipe(program(`setTimeout(() => process.stdout.write("done"), ${IDLE_MS * 6});`))
  ).ended();
  assert.equal(Slow.out(), 'done', 'never let go while something was running');
  assert.equal(Meetings.length, 1);

  assert.equal(await within(Helpers[0].Done, 'the helper to stop'), 0);
  assert.equal(Helpers[0].Log.at(-1), 'Stopping: the client has gone and nothing is left running');
  assert.equal(Broker.IsConnected(), false);
  assert.ok(Logs.includes('Administrator helper let go: nothing to do'), Logs.join(' | '));

  // Needed again, one is started again.
  const Again = await watch(Broker.SpawnPipe(program('process.stdout.write("again")'))).ended();
  assert.equal(Again.out(), 'again');
  assert.equal(Meetings.length, 2);
});

test('a helper is kept for as long as a terminal is open in it', async (t) => {
  const { Broker, Helpers, Meetings } = createHarness(t, {
    IdleCloseMs: IDLE_MS,
    HelperIdleMs: WAIT_MS * 3,
  });
  const Terminal = Broker.SpawnPty(shell());
  await within(Terminal.Started, 'the terminal to open');
  await new Promise((Resolve) => setTimeout(Resolve, IDLE_MS * 6));
  assert.equal(Broker.IsConnected(), true);
  assert.equal(Helpers[0].Code, undefined);

  // Closed, the helper has nothing left: it is let go.
  const Ended = new Promise((Resolve) => Terminal.onExit(Resolve));
  Terminal.kill();
  await within(Ended, 'the terminal to close');
  assert.equal(await within(Helpers[0].Done, 'the helper to stop'), 0);
  assert.equal(Meetings.length, 1);
});

test('a helper started for something that was stopped meanwhile is let go as well', async (t) => {
  const { Broker, Helpers } = createHarness(t, {
    IdleCloseMs: IDLE_MS,
    HelperIdleMs: WAIT_MS * 3,
  });
  const Child = Broker.SpawnPipe(program('process.stdout.write("ran")'));
  Child.kill();
  const Seen = await watch(Child).ended();
  assert.equal(Seen.out(), '');
  await until(() => Helpers.length === 1, 'the helper to have been started');
  assert.equal(await within(Helpers[0].Done, 'the helper to stop'), 0);
  assert.equal(Helpers[0].Log.at(-1), 'Stopping: the client has gone and nothing is left running');
});
