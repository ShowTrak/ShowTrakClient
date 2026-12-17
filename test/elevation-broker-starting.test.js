const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Covers src/Modules/Elevation/broker.ts: starting the helper. A start that
// fails, throws or never connects fails what was waiting for it (tried once more
// when it fails at once); things asked for together share one start; the place
// to meet is a socket only this account can reach, and what a start left behind
// is cleared away. The harness (test/helpers/elevation-broker-harness.js) runs
// the real helper loop in this process, or whatever a test starts instead.

const {
  POSIX,
  createHarness,
  program,
  shell,
  socketFolder,
  until,
  watch,
  within,
} = require('./helpers/elevation-broker-harness');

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
