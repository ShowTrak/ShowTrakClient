const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

// Covers src/Modules/Terminal/index.ts: the preference that allows a Live
// Terminal, what this machine offers the server, and the one session it runs.
// node-pty itself is replaced by a recording fake; test/terminal-pty.test.js
// runs the real thing.

const MODULE_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'Terminal', 'index.js');

function createFakePty() {
  const Spawned = [];
  return {
    Spawned,
    Module: {
      spawn(File, Args, Options) {
        if (Options.env.FAIL_SPAWN) throw new Error('posix_spawnp failed');
        const Process = {
          File,
          Args,
          Options,
          pid: 4242,
          written: [],
          resized: [],
          killed: [],
          onData: (Listener) => (Process.data = Listener),
          onExit: (Listener) => (Process.exit = Listener),
          write: (Data) => Process.written.push(Data),
          resize: (Cols, Rows) => Process.resized.push([Cols, Rows]),
          pause: () => {},
          resume: () => {},
          kill: (Signal) => Process.killed.push(Signal),
        };
        Spawned.push(Process);
        return Process;
      },
    },
  };
}

// The administrator helper, as far as a terminal is concerned: it is there or
// it is not, and asked for a pseudo-terminal it hands one back at once whose
// `Started` settles when the shell is (or is not) running.
function createFakeHelper({ mode = 'helper' } = {}) {
  const Asked = [];
  return {
    Asked,
    Module: {
      Manager: {
        Mode: () => mode,
        SpawnPty(Request) {
          const Process = {
            Request,
            pid: null,
            written: [],
            resized: [],
            killed: [],
            onData: (Listener) => (Process.data = Listener),
            onExit: (Listener) => (Process.exit = Listener),
            write: (Data) => Process.written.push(Data),
            resize: (Cols, Rows) => Process.resized.push([Cols, Rows]),
            pause: () => {},
            resume: () => {},
            kill: (Signal) => Process.killed.push(Signal),
          };
          Process.Started = new Promise((Resolve, Reject) => {
            Process.start = () => Resolve();
            Process.fail = (Message) => Reject(new Error(Message));
          });
          Asked.push(Process);
          return Process;
        },
      },
    },
  };
}

function load(t, { pty = createFakePty(), ptyError = null, helper = null } = {}) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-terminal-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const Broadcasts = [];
  const { Manager } = loadWithMocks(MODULE_PATH, {
    '../AppData': { Manager: { GetProfileDirectory: () => Dir } },
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../Broadcast': { Manager: { emit: (...Args) => Broadcasts.push(Args), on: () => {} } },
    './pty-loader': {
      LoadPty: () =>
        ptyError ? { Module: null, Error: ptyError } : { Module: pty.Module, Error: null },
    },
    ...(helper ? { '../Elevation': helper.Module } : {}),
  });
  const Sink = { output: [], exits: [] };
  Sink.Output = (ID, Data) => Sink.output.push([ID, Data]);
  Sink.Exit = (ID, Info) => Sink.exits.push([ID, Info]);
  return { Manager, Dir, File: path.join(Dir, 'Terminal.json'), Broadcasts, pty, Sink };
}

const request = (overrides) => ({ SessionID: 'tabc123', Cols: 100, Rows: 30, ...overrides });

test('a Live Terminal is allowed until switched off, and the choice persists', (t) => {
  const { Manager, File, Broadcasts } = load(t);
  assert.equal(Manager.IsAllowed(), true);
  assert.equal(Manager.SetAllowed(false), false);
  assert.equal(Manager.IsAllowed(), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(File, 'utf8')), { Allowed: false });
  assert.deepEqual(Broadcasts.at(-1), ['TerminalPreferenceChanged', false]);
  assert.equal(Manager.SetAllowed(true), true);
  assert.equal(Manager.IsAllowed(), true);
  Manager.SetAllowed(false);
  Manager.ResetPreference();
  assert.equal(fs.existsSync(File), false);
  assert.equal(Manager.IsAllowed(), true, 'a factory reset goes back to allowed');
});

test('only an explicit "no" switches it off', (t) => {
  const { Manager, File } = load(t);
  for (const Content of ['{ not json', 'null', '{}', '{"Allowed":"false"}', '{"Allowed":0}']) {
    fs.writeFileSync(File, Content);
    assert.equal(Manager.IsAllowed(), true, Content);
  }
  // Anything but true is a "no" when setting it.
  assert.equal(Manager.SetAllowed('yes'), false);
  assert.equal(Manager.IsAllowed(), false);
});

test('nothing is offered on an unencrypted connection, whatever else is true', (t) => {
  const { Manager } = load(t);
  assert.deepEqual(Manager.Availability(false), {
    Available: false,
    Reason: 'unencrypted',
    Shells: [],
  });
});

test('an encrypted connection is offered the shells, without their paths', (t) => {
  const { Manager } = load(t);
  const Offer = Manager.Availability(true);
  assert.equal(Offer.Available, true);
  assert.equal(Offer.Reason, null);
  assert.ok(Offer.Shells.length > 0);
  for (const Shell of Offer.Shells) {
    // Never the file it is, or what it is started with.
    assert.deepEqual(
      Object.keys(Shell).sort(),
      Shell.Elevated ? ['Elevated', 'ID', 'Label'] : ['ID', 'Label']
    );
  }
  // The default is an ordinary shell: administrator rights are asked for by name.
  assert.equal(Offer.Shells[0].Elevated, undefined);
});

test('switched off, it is offered to nobody: that outranks every other reason', (t) => {
  const { Manager } = load(t);
  Manager.SetAllowed(false);
  for (const Encrypted of [true, false]) {
    assert.deepEqual(Manager.Availability(Encrypted), {
      Available: false,
      Reason: 'disabled',
      Shells: [],
    });
  }
});

test('a machine where the terminal component did not load says unsupported', (t) => {
  const { Manager, Sink } = load(t, { ptyError: 'no binary for linux-riscv64' });
  assert.deepEqual(Manager.Availability(true), {
    Available: false,
    Reason: 'unsupported',
    Shells: [],
  });
  assert.deepEqual(Manager.Open(request(), true, Sink), {
    Ok: false,
    Error: 'Live Terminal is not available on this client',
  });
});

test('opening starts the default shell in the home folder, at the size asked for', (t) => {
  const { Manager, pty, Sink, Broadcasts } = load(t);
  const Result = Manager.Open(request(), true, Sink);
  assert.equal(Result.Ok, true);
  assert.deepEqual(Object.keys(Result.Shell).sort(), ['ID', 'Label']);
  assert.equal(pty.Spawned.length, 1);
  const Process = pty.Spawned[0];
  assert.equal(Process.Options.cols, 100);
  assert.equal(Process.Options.rows, 30);
  assert.equal(Process.Options.cwd, os.homedir());
  assert.equal(Process.Options.name, 'xterm-256color');
  assert.equal(typeof Process.Options.env, 'object');
  assert.equal(Manager.ActiveCount(), 1);
  assert.deepEqual(Broadcasts.at(-1), ['TerminalSessionsChanged', 1]);
});

test('a request is refused on its own merits: unencrypted, switched off, unnamed, unknown shell', (t) => {
  const { Manager, pty, Sink } = load(t);
  assert.match(Manager.Open(request(), false, Sink).Error, /encrypted connection/);
  for (const Bad of [
    null,
    undefined,
    'x',
    {},
    { SessionID: '' },
    { SessionID: 'has space' },
    { SessionID: 42 },
  ]) {
    assert.match(Manager.Open(Bad, true, Sink).Error, /did not name a session/);
  }
  assert.match(
    Manager.Open(request({ Shell: '/bin/rm' }), true, Sink).Error,
    /shell is not available/
  );
  Manager.SetAllowed(false);
  assert.match(Manager.Open(request(), true, Sink).Error, /switched off on this client/);
  assert.equal(pty.Spawned.length, 0, 'nothing was ever started');
  assert.equal(Manager.ActiveCount(), 0);
});

test('a shell that fails to start is reported, and leaves no session behind', (t) => {
  const { Manager, Sink } = load(t);
  process.env.FAIL_SPAWN = '1';
  t.after(() => delete process.env.FAIL_SPAWN);
  const Result = Manager.Open(request(), true, Sink);
  assert.equal(Result.Ok, false);
  assert.match(Result.Error, /Could not start .*posix_spawnp failed/);
  assert.equal(Manager.ActiveCount(), 0);
});

test('input, resize and close reach the open session only, by its id', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Manager, pty, Sink } = load(t);
  Manager.Open(request(), true, Sink);
  const Process = pty.Spawned[0];
  Manager.Input('tabc123', 'ls\r');
  Manager.Input('someone-else', 'whoami\r');
  Manager.Input('tabc123', '');
  Manager.Input('tabc123', 42);
  Manager.Input('tabc123', 'x'.repeat(64 * 1024 + 1));
  assert.deepEqual(Process.written, ['ls\r']);
  Manager.Resize('tabc123', 132, 43);
  Manager.Resize('someone-else', 10, 10);
  assert.deepEqual(Process.resized, [[132, 43]]);
  Manager.Close('someone-else');
  assert.equal(Process.killed.length, 0);

  Process.data('hello');
  t.mock.timers.tick(16);
  assert.deepEqual(Sink.output, [['tabc123', 'hello']]);

  Manager.Close('tabc123');
  assert.equal(Process.killed.length, 1);
  Process.exit({ exitCode: 0, signal: 1 });
  assert.deepEqual(Sink.exits, [['tabc123', { ExitCode: null, Signal: null, Reason: 'closed' }]]);
  assert.equal(Manager.ActiveCount(), 0);
});

test('a shell exiting by itself ends the session and tells the server', (t) => {
  const { Manager, pty, Sink, Broadcasts } = load(t);
  Manager.Open(request(), true, Sink);
  pty.Spawned[0].exit({ exitCode: 2, signal: 0 });
  assert.deepEqual(Sink.exits, [['tabc123', { ExitCode: 2, Signal: null, Reason: null }]]);
  assert.equal(Manager.ActiveCount(), 0);
  assert.deepEqual(Broadcasts.at(-1), ['TerminalSessionsChanged', 0]);
});

test('one session at a time: opening another ends the first', (t) => {
  const { Manager, pty, Sink } = load(t);
  Manager.Open(request({ SessionID: 'first' }), true, Sink);
  const Result = Manager.Open(request({ SessionID: 'second' }), true, Sink);
  assert.equal(Result.Ok, true);
  assert.equal(pty.Spawned.length, 2);
  assert.equal(pty.Spawned[0].killed.length, 1);
  assert.equal(Manager.ActiveCount(), 1);
  pty.Spawned[0].exit({ exitCode: 0, signal: 1 });
  assert.deepEqual(Sink.exits, [['first', { ExitCode: null, Signal: null, Reason: 'replaced' }]]);
  // The old shell going does not disturb the new session.
  assert.equal(Manager.ActiveCount(), 1);
  Manager.Input('second', 'pwd\r');
  assert.deepEqual(pty.Spawned[1].written, ['pwd\r']);
  Manager.Input('first', 'nope\r');
  assert.deepEqual(pty.Spawned[0].written, []);
});

test('losing the connection ends the session at once', (t) => {
  const { Manager, pty, Sink, Broadcasts } = load(t);
  Manager.Open(request(), true, Sink);
  Manager.CloseAll('client-disconnected');
  assert.equal(Manager.ActiveCount(), 0, 'free for a new session straight away');
  assert.deepEqual(Broadcasts.at(-1), ['TerminalSessionsChanged', 0]);
  assert.equal(pty.Spawned[0].killed.length, 1);
  pty.Spawned[0].exit({ exitCode: 0, signal: 1 });
  assert.deepEqual(Sink.exits.at(-1), [
    'tabc123',
    { ExitCode: null, Signal: null, Reason: 'client-disconnected' },
  ]);
  // Nothing open: nothing to do.
  Manager.CloseAll('client-disconnected');
  assert.equal(pty.Spawned[0].killed.length, 1);
});

// node-pty waits for every shell it started before it lets the app end.
test('quitting ends the open session outright, and one still being given time to go', (t) => {
  const { Manager, pty, Sink } = load(t);
  assert.equal(Manager.HasLivingShells(), false);
  Manager.Open(request(), true, Sink);
  // A process id that is there to be found.
  pty.Spawned[0].pid = process.pid;
  Manager.Open(request({ SessionID: 'tsecond' }), true, Sink);
  pty.Spawned[1].pid = process.pid;
  const [Replaced, Open] = pty.Spawned;
  assert.equal(Manager.HasLivingShells(), true);

  assert.equal(Manager.EndForQuit(), true);
  assert.equal(Manager.ActiveCount(), 0);
  if (process.platform !== 'win32') {
    assert.equal(Replaced.killed.at(-1), 'SIGKILL');
    assert.equal(Open.killed.at(-1), 'SIGKILL');
  }
  assert.equal(Manager.HasLivingShells(), true, 'not gone until they are');
  Replaced.exit({ exitCode: 0, signal: 9 });
  assert.equal(Manager.HasLivingShells(), true);
  Open.exit({ exitCode: 0, signal: 9 });
  assert.equal(Manager.HasLivingShells(), false);
  assert.equal(Manager.EndForQuit(), false, 'none left');
});

test('a shell the helper runs is the helper to wait for, not this app', async (t) => {
  const helper = createFakeHelper();
  const { Manager, Sink } = load(t, { helper });
  const Answer = Manager.Open(request({ Shell: 'administrator' }), true, Sink);
  helper.Asked[0].start();
  assert.equal((await Answer).Ok, true);
  assert.equal(Manager.HasLivingShells(), false);
  assert.equal(Manager.EndForQuit(), false);
  assert.equal(helper.Asked[0].killed.length, 1, 'still asked to end');
});

test('switching it off in the config window ends the open session', (t) => {
  const { Manager, pty, Sink } = load(t);
  Manager.Open(request(), true, Sink);
  Manager.SetAllowed(false);
  assert.equal(pty.Spawned[0].killed.length, 1);
  assert.equal(Manager.ActiveCount(), 0);
  pty.Spawned[0].exit({ exitCode: 0, signal: 1 });
  assert.equal(Sink.exits.at(-1)[1].Reason, 'disabled');
});

// --- A shell the administrator helper starts (Modules/Elevation) -----------------

const ADMIN = { Shell: 'administrator' };

test('with the helper installed, an administrator shell is offered and marked as one', (t) => {
  const { Manager } = load(t, { helper: createFakeHelper() });
  const { Shells } = Manager.Availability(true);
  const Elevated = Shells.filter((Shell) => Shell.Elevated === true);
  assert.ok(Elevated.length >= 1);
  assert.equal(Elevated[0].ID, 'administrator');
  // How it is started is this machine's business.
  for (const Shell of Shells) assert.ok(!('Helper' in Shell) && !('File' in Shell));
  // Never what a request that names no shell gets.
  assert.notEqual(Shells[0].ID, 'administrator');
});

test('an administrator shell is started by the helper, and answered once it is running', async (t) => {
  const helper = createFakeHelper();
  const { Manager, pty, Sink, Broadcasts } = load(t, { helper });
  const Answer = Manager.Open(request(ADMIN), true, Sink);
  assert.ok(Answer instanceof Promise, 'the helper may have to be started first');
  assert.equal(helper.Asked.length, 1);
  assert.equal(pty.Spawned.length, 0, 'nothing is started from this process');
  const Process = helper.Asked[0];
  assert.equal(Process.Request.Cols, 100);
  assert.equal(Process.Request.Rows, 30);
  // In the home of the account the helper runs as, which only it knows.
  assert.equal(Process.Request.Cwd, null);
  assert.equal(typeof Process.Request.Env, 'object');
  if (process.platform === 'win32') {
    assert.match(Process.Request.File, /powershell\.exe$/i);
  } else {
    // That account's own login shell, whatever it is.
    assert.equal(Process.Request.File, null);
    assert.deepEqual(Process.Request.Args, []);
  }
  // Not a session until it is running.
  assert.equal(Manager.ActiveCount(), 0);

  Process.start();
  const Result = await Answer;
  assert.equal(Result.Ok, true);
  assert.deepEqual(Result.Shell, {
    ID: 'administrator',
    Label: process.platform === 'win32' ? 'PowerShell (administrator)' : 'Administrator',
    Elevated: true,
  });
  assert.equal(Manager.ActiveCount(), 1);
  assert.deepEqual(Broadcasts.at(-1), ['TerminalSessionsChanged', 1]);

  // From here on it is a session like any other.
  Manager.Input('tabc123', 'whoami\r');
  assert.deepEqual(Process.written, ['whoami\r']);
  Manager.Resize('tabc123', 120, 40);
  assert.deepEqual(Process.resized, [[120, 40]]);
  Process.data('root\r\n');
  Process.exit({ exitCode: 0 });
  assert.equal(Manager.ActiveCount(), 0);
  assert.deepEqual(Sink.exits.at(-1)[0], 'tabc123');
});

test('a helper that cannot start the shell is reported, and leaves no session behind', async (t) => {
  const helper = createFakeHelper();
  const { Manager, Sink } = load(t, { helper });
  const Answer = Manager.Open(request(ADMIN), true, Sink);
  helper.Asked[0].fail('sudo wants a password for it: the administrator helper is not installed');
  const Result = await Answer;
  assert.equal(Result.Ok, false);
  assert.match(Result.Error, /^Could not start .*sudo wants a password/);
  assert.equal(Manager.ActiveCount(), 0);
  // And the next one is free to start.
  assert.equal(Manager.Open(request(), true, Sink).Ok, true);
});

test('closed while the helper was still starting it, the shell is ended and never becomes a session', async (t) => {
  for (const Close of [
    (Manager) => Manager.Close('tabc123'),
    (Manager) => Manager.CloseAll('client-disconnected'),
  ]) {
    const helper = createFakeHelper();
    const { Manager, Sink } = load(t, { helper });
    const Answer = Manager.Open(request(ADMIN), true, Sink);
    Close(Manager);
    helper.Asked[0].start();
    const Result = await Answer;
    assert.deepEqual(Result, { Ok: false, Error: 'The session was closed before it started' });
    assert.equal(helper.Asked[0].killed.length, 1, 'not left running as administrator');
    assert.equal(Manager.ActiveCount(), 0);
    assert.deepEqual(Sink.exits, []);
  }
});

test('closing some other session leaves the one being started alone', async (t) => {
  const helper = createFakeHelper();
  const { Manager, Sink } = load(t, { helper });
  const Answer = Manager.Open(request(ADMIN), true, Sink);
  Manager.Close('someone-else');
  helper.Asked[0].start();
  assert.equal((await Answer).Ok, true);
  assert.equal(helper.Asked[0].killed.length, 0);
});

test('one at a time holds while the helper is starting: the later request wins', async (t) => {
  const helper = createFakeHelper();
  const { Manager, pty, Sink } = load(t, { helper });
  const First = Manager.Open(request({ SessionID: 'first', ...ADMIN }), true, Sink);
  // An ordinary shell is asked for before the administrator one is up.
  const Second = Manager.Open(request({ SessionID: 'second' }), true, Sink);
  assert.equal(Second.Ok, true);
  helper.Asked[0].start();
  assert.equal((await First).Ok, false);
  assert.equal(helper.Asked[0].killed.length, 1);
  assert.equal(Manager.ActiveCount(), 1);
  Manager.Input('second', 'pwd\r');
  assert.deepEqual(pty.Spawned[0].written, ['pwd\r']);

  // And the other way about: an administrator shell replaces an open one.
  const Third = Manager.Open(request({ SessionID: 'third', ...ADMIN }), true, Sink);
  assert.equal(pty.Spawned[0].killed.length, 1);
  helper.Asked[1].start();
  assert.equal((await Third).Ok, true);
  Manager.Input('third', 'id\r');
  assert.deepEqual(helper.Asked[1].written, ['id\r']);
});

test('an administrator shell is refused like any other on a plain connection or when switched off', (t) => {
  const helper = createFakeHelper();
  const { Manager, Sink } = load(t, { helper });
  assert.match(Manager.Open(request(ADMIN), false, Sink).Error, /encrypted connection/);
  Manager.SetAllowed(false);
  assert.match(Manager.Open(request(ADMIN), true, Sink).Error, /switched off on this client/);
  assert.equal(helper.Asked.length, 0, 'the helper was never asked');
});

test('without the helper nothing is asked of it', (t) => {
  const helper = createFakeHelper({ mode: null });
  const { Manager, Sink } = load(t, { helper });
  const Result = Manager.Open(request(), true, Sink);
  assert.equal(Result.Ok, true);
  assert.equal(helper.Asked.length, 0);
  for (const Shell of Manager.Availability(true).Shells) {
    assert.notEqual(Shell.Label, 'Administrator');
    assert.doesNotMatch(Shell.Label, /\(administrator\)/);
  }
});
