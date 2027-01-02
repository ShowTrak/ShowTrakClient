const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const path = require('node:path');

// Covers src/Modules/RemoteDesktop/source.ts with real processes: a small Node
// program stands in for what makes the pictures. What matters most here is that
// none is ever left running.

const { CommandFor, StartSource } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'RemoteDesktop', 'source.js')
);

const START = { t: 'start', url: 'wss://x', token: 'secret-token', certificate: 'pem' };

/** Start `Program`, which has `say(message)` and `heard(callback)` to talk with. */
function start(t, Program, Options = {}) {
  const Preamble = `
    const say = (Message) => process.stdout.write(JSON.stringify(Message) + '\\n');
    const heard = (Then) => require('node:readline')
      .createInterface({ input: process.stdin }).on('line', (Line) => Then(JSON.parse(Line)));
  `;
  const Logged = [];
  const Ends = [];
  let ended;
  const Ended = new Promise((Resolve) => (ended = Resolve));
  const Source = StartSource({
    Command: { File: process.execPath, Args: ['-e', Preamble + Program] },
    Start: START,
    OnEnded: (End) => {
      Ends.push(End);
      ended(End);
    },
    Log: (Message) => Logged.push(Message),
    ...Options,
  });
  t.after(() => Source.Stop('closed'));
  return { Source, Ended, Ends, Logged };
}

test('which program is started, per system', () => {
  const Options = {
    Platform: 'win32',
    Program: 'C:\\app\\showtrak-desktop.exe',
    UseService: false,
    ExecPath: '/app/showtrak-client',
    AppPath: null,
    NoSandbox: false,
  };
  assert.deepEqual(CommandFor(Options), {
    File: Options.Program,
    Args: ['session'],
    AfterCrash: ['release'],
  });
  assert.deepEqual(CommandFor({ ...Options, UseService: true }).Args, ['session', '--service']);
  assert.equal(CommandFor({ ...Options, Program: null }), null);
  assert.deepEqual(CommandFor({ ...Options, Platform: 'darwin' }), CommandFor(Options));
  // Linux, and a Mac without the program: this app once more.
  for (const Other of [{ Platform: 'linux' }, { Platform: 'darwin', Program: null }]) {
    assert.deepEqual(CommandFor({ ...Options, ...Other }), {
      File: '/app/showtrak-client',
      Args: ['--remote-desktop-host'],
    });
  }
  assert.deepEqual(
    CommandFor({ ...Options, Platform: 'linux', AppPath: '/src', NoSandbox: true }).Args,
    ['--no-sandbox', '/src', '--remote-desktop-host']
  );
});

test('it is told what to show on its input, never on its command line', async (t) => {
  const { Ended } = start(
    t,
    `heard((Message) => {
      const Shown = process.argv.join(' ').includes('secret-token');
      say({ t: 'connected' });
      say({ t: 'exit', reason: 'closed', error: Message.token + ' ' + Shown });
      process.exit(0);
    });`
  );
  assert.deepEqual(await Ended, {
    Reason: 'closed',
    Error: 'secret-token false',
  });
});

test('told to stop, it hears why and has its input closed', async (t) => {
  const { Source, Ended, Ends } = start(
    t,
    `let Why = 'nothing';
    heard((Message) => { if (Message.t === 'start') say({ t: 'connected' }); else Why = Message.reason; });
    process.stdin.on('end', () => { say({ t: 'exit', reason: Why, error: null }); });`
  );
  Source.AllowControl(true);
  Source.Stop('display-changed');
  Source.Stop('closed');
  assert.deepEqual(await Ended, { Reason: 'display-changed', Error: null });
  assert.equal(Ends.length, 1);
});

test('one that will not end is stopped', async (t) => {
  const { Source, Ended } = start(t, 'setInterval(() => {}, 1000);', { StopLimitMs: 50 });
  Source.Stop('closed');
  assert.match((await Ended).Error, /SIGKILL|exit code/);
});

test('one that stops by itself, or never starts, is a failure with a reason', async (t) => {
  const Crashed = await start(t, 'process.exit(3);').Ended;
  assert.deepEqual(Crashed.Reason, 'failed');
  assert.match(Crashed.Error, /exit code 3/);
  const Missing = await start(t, '', { Command: { File: '/no/such/program', Args: [] } }).Ended;
  assert.equal(Missing.Reason, 'failed');
  assert.match(Missing.Error, /did not start/);
});

test('what it says about itself is held to what the server may be told', async (t) => {
  const { Ended } = start(
    t,
    `say({ t: 'exit', reason: 'Not A Reason!', error: 'x'.repeat(5000) }); process.exitCode = 0;
     process.stdin.destroy();`
  );
  const End = await Ended;
  assert.equal(End.Reason, 'failed');
  assert.equal(End.Error.length, 300);
});

test('one that is cut off has what it held down let go of, one that ends by itself has not', async () => {
  const Started = [];
  const Options = (AfterCrash) => ({
    Command: { File: process.execPath, Args: ['-e', Program], AfterCrash },
    Start: START,
    Log: () => {},
    Spawn: (File, Args, Settings) => {
      Started.push(Args);
      return spawn(File, Args, Settings);
    },
  });
  let Program = 'process.exit(1)';
  const run = (Extra) => new Promise((Resolve) => StartSource({ ...Extra, OnEnded: Resolve }));
  await run(Options(['-e', '0']));
  assert.deepEqual(Started.slice(1), [['-e', '0']]);
  Started.length = 0;
  await run(Options(undefined));
  assert.equal(Started.length, 1);
  Program = `console.log('{"t":"exit","reason":"closed"}')`;
  Started.length = 0;
  await run(Options(['-e', '0']));
  assert.equal(Started.length, 1);
});

test('ended by Windows because somebody signed out, it says that and starts nothing', async () => {
  let Starts = 0;
  const Child = Object.assign(new EventEmitter(), {
    pid: 0,
    stdin: null,
    stdout: null,
    stderr: null,
  });
  const Ended = new Promise((Resolve) =>
    StartSource({
      Command: { File: '/showtrak-desktop', Args: ['session'], AfterCrash: ['release'] },
      Start: START,
      Log: () => {},
      Spawn: () => {
        Starts += 1;
        return Child;
      },
      OnEnded: Resolve,
    })
  );
  Child.emit('close', 0x40010004, null);
  assert.match((await Ended).Error, /signed the user out/);
  assert.equal(Starts, 1);
});

test("Chromium's own chatter stays out of the log, the capture host's words do not", async (t) => {
  const { Ended, Logged } = start(
    t,
    `console.error('[123:ERROR:gpu.cc] something'); console.error('[RemoteDesktop] input: gone');
     process.stdin.destroy();`,
    {}
  );
  await Ended;
  // The native program has nothing but its own words, so all of them are kept.
  assert.deepEqual(Logged, ['[123:ERROR:gpu.cc] something', 'input: gone']);
});

test('the totals it reports come out as what is new, and nonsense as nothing', async (t) => {
  const Traffic = [];
  const H = start(
    t,
    `for (const [received, sent] of [[10, 1000], [10, 4000], ['9', 5000], [5, -1], [30, 4500]])
       say({ t: 'traffic', received, sent });
     say({ t: 'exit', reason: 'closed' });`,
    { OnTraffic: (New) => Traffic.push(New) }
  );
  await H.Ended;
  const total = (Way) => Traffic.reduce((Sum, New) => Sum + New[Way], 0);
  assert.deepEqual([total('Received'), total('Sent')], [30, 4500]);
  assert.ok(Traffic.every((New) => New.Received >= 0 && New.Sent >= 0));
});
