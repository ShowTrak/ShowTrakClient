const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Elevation/broker.ts: who is at the other end of the
// socket. A helper without administrator rights is refused (unless trying
// things out from source), the client proves itself and asks in the words
// agreed, and a stranger without the proof, a second connection, or something
// unreadable fails the start. The harness (test/helpers/elevation-broker-harness.js)
// runs the real helper loop in this process; some tests put something else at
// the far end instead.

const { Prove, WIRE_VERSION } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'wire.js')
);
const {
  NOT_THE_HELPER,
  PEER_NONCE,
  createHarness,
  hello,
  program,
  shell,
  until,
  watch,
  within,
} = require('./helpers/elevation-broker-harness');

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
