const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Covers src/Modules/Elevation/broker.ts: the helper going away mid-run, being
// let go by the client, stopping by itself with nothing to do, and the client
// letting an idle one go. The harness (test/helpers/elevation-broker-harness.js)
// runs the real helper loop in this process.

const {
  IDLE_MS,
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
} = require('./helpers/elevation-broker-harness');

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

test('a helper let go with nothing left to do stops at once, however long it would have stayed', async (t) => {
  const { Broker, Helpers } = createHarness(t, { HelperIdleMs: 60_000 });
  await Broker.Try();
  Broker.Close();
  assert.equal(await within(Helpers[0].Done, 'the helper to stop'), 0);
  assert.equal(Helpers[0].Log.at(-1), 'Stopping: the client has gone and nothing is left running');
});

test('a helper that was let go has ended once its process has, not when its connection closes', async (t) => {
  const Process = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
  t.after(() => Process.kill());
  const { Broker, Peers } = createHarness(t, {
    Start: (Meeting, _OnEnded, Harness) => {
      Harness.connectPeer(Meeting, (Message, Peer) => {
        if (Message.T === 'challenge') Peer.Send(hello(Meeting, Message, { Pid: Process.pid }));
      });
    },
  });
  await within(Broker.Ended(), 'no helper to have ended');

  await Broker.Try();
  Broker.Close();
  let Ended = false;
  const Waiting = Broker.Ended().then(() => (Ended = true));
  await until(() => Peers[0].Socket.closed, 'the connection to close');
  await new Promise((Resolve) => setTimeout(Resolve, 120));
  assert.equal(Ended, false, 'its process is still running');
  Process.kill();
  await within(Waiting, 'the helper to have ended');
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
  { skip: POSIX ? false : 'Windows meets on a named pipe, which has no folder to be too deep' },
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
