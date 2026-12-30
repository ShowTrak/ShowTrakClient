const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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

// This file: a program run through the helper from start to finish, stopping
// one, and a terminal in the helper. The broker's harness is in
// test/helpers/elevation-broker-harness.js; who is at the other end, starting the
// helper, and the helper going away have files of their own
// (elevation-broker-handshake, -starting, -lifetime).

const {
  CHILD_ENV,
  POSIX,
  createHarness,
  hello,
  program,
  shell,
  until,
  watch,
  within,
} = require('./helpers/elevation-broker-harness');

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

// --- A program that is spoken to ---------------------------------------------------

test('a program that listens hears all of it in order, also what was said before it ran', async (t) => {
  const { Broker } = createHarness(t);
  const Child = Broker.SpawnPipe({
    ...program('process.stdin.pipe(process.stdout);'),
    Listens: true,
  });
  Child.Say('one ');
  Child.Say('é 🎵 ');
  const Watching = watch(Child);
  await new Promise((Done) => Child.once('spawn', Done));
  Child.Say('three');
  Child.EndInput();
  const Seen = await Watching.ended();
  assert.equal(Seen.out(), 'one é 🎵 three');
  assert.deepEqual(Seen.Events.at(-1), ['close', 0, null]);
});
