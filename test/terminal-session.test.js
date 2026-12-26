const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Terminal/session.ts: one Live Terminal session - how its
// output is batched for the wire, how a shell that prints faster than the far
// end draws is held, and every way a session ends.

const { CreateSession, NormalizeSize, MAX_CHUNK_CHARS } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'Terminal', 'session.js')
);

function createPty() {
  const Pty = {
    calls: [],
    data: null,
    exit: null,
    onData: (Listener) => {
      Pty.data = Listener;
    },
    onExit: (Listener) => {
      Pty.exit = Listener;
    },
    write: (Data) => Pty.calls.push(['write', Data]),
    resize: (Cols, Rows) => Pty.calls.push(['resize', Cols, Rows]),
    pause: () => Pty.calls.push(['pause']),
    resume: () => Pty.calls.push(['resume']),
    kill: (Signal) => Pty.calls.push(['kill', Signal]),
  };
  return Pty;
}

function createSession(t, Options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Pty = createPty();
  const Output = [];
  const Exits = [];
  const Session = CreateSession(
    Pty,
    { Output: (Data) => Output.push(Data), Exit: (Info) => Exits.push(Info) },
    Options
  );
  return { Pty, Output, Exits, Session, tick: (Ms) => t.mock.timers.tick(Ms) };
}

const called = (Pty, Name) => Pty.calls.filter((Call) => Call[0] === Name);

test('output is gathered for a frame and sent as one message', (t) => {
  const { Pty, Output, tick } = createSession(t);
  Pty.data('a');
  Pty.data('b');
  Pty.data('c');
  assert.deepEqual(Output, []);
  tick(16);
  assert.deepEqual(Output, ['abc']);
  Pty.data('d');
  tick(16);
  assert.deepEqual(Output, ['abc', 'd']);
});

test('a burst is sent at once, in messages no larger than the limit, in order', (t) => {
  const { Pty, Output } = createSession(t);
  const Burst = 'x'.repeat(MAX_CHUNK_CHARS) + 'y'.repeat(MAX_CHUNK_CHARS) + 'z'.repeat(10);
  Pty.data(Burst);
  assert.deepEqual(
    Output.map((Chunk) => Chunk.length),
    [MAX_CHUNK_CHARS, MAX_CHUNK_CHARS, 10]
  );
  assert.equal(Output.join(''), Burst);
});

test('the shell is held when too much output is unacknowledged, and released as it is drawn', (t) => {
  const { Pty, Output, Session, tick } = createSession(t, {
    HighWaterChars: 100,
    LowWaterChars: 40,
  });
  Pty.data('x'.repeat(60));
  tick(16);
  assert.equal(called(Pty, 'pause').length, 0);
  Pty.data('x'.repeat(60));
  tick(16);
  assert.equal(called(Pty, 'pause').length, 1, 'held once past the high-water mark');
  // More arriving while held does not hold it twice.
  Pty.data('x'.repeat(10));
  tick(16);
  assert.equal(called(Pty, 'pause').length, 1);
  assert.equal(Output.join('').length, 130);

  Session.Ack(50);
  assert.equal(called(Pty, 'resume').length, 0, '80 still on its way');
  Session.Ack(50);
  assert.equal(called(Pty, 'resume').length, 1, 'released at the low-water mark');
  Session.Ack(1000);
  assert.equal(called(Pty, 'resume').length, 1);
});

test('nonsense acknowledgements change nothing', (t) => {
  const { Pty, Session, tick } = createSession(t, { HighWaterChars: 10, LowWaterChars: 5 });
  Pty.data('x'.repeat(20));
  tick(16);
  for (const Bad of [0, -5, NaN, Infinity, 'ten', null, undefined]) Session.Ack(Bad);
  assert.equal(called(Pty, 'resume').length, 0);
  Session.Ack(20);
  assert.equal(called(Pty, 'resume').length, 1);
});

test('a shell that exits reports its code, after its last output', (t) => {
  const { Pty, Output, Exits, Session } = createSession(t);
  const Order = [];
  Pty.data('bye');
  // Not yet flushed when the exit arrives.
  const Sink = Exits;
  Pty.exit({ exitCode: 3, signal: 0 });
  Order.push(...Output, ...Sink.map(() => 'exit'));
  assert.deepEqual(Order, ['bye', 'exit']);
  assert.deepEqual(Exits, [{ ExitCode: 3, Signal: null, Reason: null }]);
  assert.equal(Session.IsOpen(), false);
});

test('a shell ended by a signal reports the signal', (t) => {
  const { Pty, Exits } = createSession(t);
  Pty.exit({ exitCode: 0, signal: 9 });
  assert.deepEqual(Exits, [{ ExitCode: 0, Signal: 9, Reason: null }]);
});

test('closing asks the shell to go, and reports the reason instead of a code', (t) => {
  const { Pty, Output, Exits, Session, tick } = createSession(t);
  Session.Close('closed');
  assert.deepEqual(called(Pty, 'kill'), [['kill', undefined]]);
  assert.deepEqual(Exits, [], 'not over until the shell has gone');
  // What it prints on the way out is not sent to anyone.
  Pty.data('logout\r\n');
  tick(16);
  assert.deepEqual(Output, []);
  Pty.exit({ exitCode: 0, signal: 1 });
  assert.deepEqual(Exits, [{ ExitCode: null, Signal: null, Reason: 'closed' }]);
  // The forced kill is no longer pending.
  tick(10000);
  assert.equal(called(Pty, 'kill').length, 1);
  assert.equal(Exits.length, 1);
});

test('a shell that ignores the request is killed, and the session is over regardless', (t) => {
  const { Pty, Exits, Session, tick } = createSession(t, { KillGraceMs: 3000 });
  Session.Close('client-disconnected');
  tick(2999);
  assert.equal(Exits.length, 0);
  tick(1);
  assert.deepEqual(called(Pty, 'kill'), [
    ['kill', undefined],
    ['kill', 'SIGKILL'],
  ]);
  assert.deepEqual(Exits, [{ ExitCode: null, Signal: null, Reason: 'client-disconnected' }]);
  // The process finally reporting its exit is not a second end.
  Pty.exit({ exitCode: 0, signal: 9 });
  assert.equal(Exits.length, 1);
});

test('Windows gets no signal: a pty there does not take one', (t) => {
  const { Pty, Exits, Session, tick } = createSession(t, { Signals: false });
  Session.Close('closed');
  tick(3000);
  assert.deepEqual(called(Pty, 'kill'), [['kill', undefined]]);
  assert.equal(Exits.length, 1);
});

test('a held shell is released before it is closed, so it can go', (t) => {
  const { Pty, Session, tick } = createSession(t, { HighWaterChars: 5, LowWaterChars: 1 });
  Pty.data('x'.repeat(10));
  tick(16);
  assert.equal(called(Pty, 'pause').length, 1);
  Session.Close('closed');
  assert.deepEqual(
    Pty.calls.slice(-2).map((Call) => Call[0]),
    ['resume', 'kill']
  );
});

test('nothing reaches a session that is closing or over', (t) => {
  const { Pty, Session } = createSession(t);
  Session.Write('ls\r');
  Session.Resize(120, 40);
  assert.deepEqual(Pty.calls, [
    ['write', 'ls\r'],
    ['resize', 120, 40],
  ]);
  Session.Close('closed');
  Session.Write('rm -rf /\r');
  Session.Resize(10, 10);
  Session.Close('again');
  assert.equal(called(Pty, 'write').length, 1);
  assert.equal(called(Pty, 'resize').length, 1);
  assert.equal(called(Pty, 'kill').length, 1);
  Pty.exit({ exitCode: 0 });
  Session.Write('x');
  Session.Ack(5);
  assert.equal(called(Pty, 'write').length, 1);
});

test('a pty that throws (it has already gone) never takes the client down', (t) => {
  const { Pty, Session, tick } = createSession(t, { HighWaterChars: 1, LowWaterChars: 0 });
  for (const Name of ['write', 'resize', 'pause', 'resume', 'kill']) {
    Pty[Name] = () => {
      throw new Error('EBADF');
    };
  }
  Session.Write('x');
  Session.Resize(80, 24);
  Pty.data('xx');
  tick(16);
  Session.Ack(2);
  Session.Close('closed');
  tick(5000);
  assert.equal(Session.IsOpen(), false);
});

test('sizes are whole numbers within sane bounds, with a default for nonsense', () => {
  assert.deepEqual(NormalizeSize(120, 40), { Cols: 120, Rows: 40 });
  assert.deepEqual(NormalizeSize(120.9, 40.2), { Cols: 120, Rows: 40 });
  assert.deepEqual(NormalizeSize(0, 0), { Cols: 2, Rows: 1 });
  assert.deepEqual(NormalizeSize(100000, 100000), { Cols: 500, Rows: 300 });
  assert.deepEqual(NormalizeSize('wide', undefined), { Cols: 80, Rows: 24 });
  assert.deepEqual(NormalizeSize(Infinity, NaN), { Cols: 80, Rows: 24 });
});

test('ended at once: killed outright, with nothing left to wait for', (t) => {
  const { Pty, Exits, Session, tick } = createSession(t);
  Session.Kill('client-disconnected');
  assert.deepEqual(called(Pty, 'kill'), [['kill', 'SIGKILL']]);
  assert.deepEqual(Exits, [{ ExitCode: null, Signal: null, Reason: 'client-disconnected' }]);
  Pty.exit({ exitCode: 0, signal: 9 });
  tick(10_000);
  assert.equal(Exits.length, 1, 'reported once');
  Session.Kill('client-disconnected');
  assert.equal(called(Pty, 'kill').length, 1, 'gone: nothing to kill');
});

test('ended at once while it is being given time to go: that time is over', (t) => {
  const { Pty, Exits, Session } = createSession(t);
  Session.Close('closed');
  Session.Kill('client-disconnected');
  assert.deepEqual(called(Pty, 'kill'), [
    ['kill', undefined],
    ['kill', 'SIGKILL'],
  ]);
  assert.deepEqual(Exits, [{ ExitCode: null, Signal: null, Reason: 'closed' }]);
});

test('ended at once on Windows, where a pty takes no signals', (t) => {
  const { Pty, Session } = createSession(t, { Signals: false });
  Session.Kill('client-disconnected');
  assert.deepEqual(called(Pty, 'kill'), [['kill', undefined]]);
});

test('a shell is running until it is seen, or found, to have gone', (t) => {
  const { Pty, Session, tick } = createSession(t);
  assert.equal(Session.IsRunning(), true);
  Session.Close('closed');
  tick(10_000);
  assert.equal(Session.IsOpen(), false, 'over for the server');
  assert.equal(Session.IsRunning(), true, 'and still there');
  Pty.pid = process.pid;
  assert.equal(Session.IsRunning(), true);
  Pty.pid = 2 ** 30;
  assert.equal(Session.IsRunning(), false, 'no such process');
  Pty.pid = process.pid;
  Pty.exit({ exitCode: 0 });
  assert.equal(Session.IsRunning(), false);
});
