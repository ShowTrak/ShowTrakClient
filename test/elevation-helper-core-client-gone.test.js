const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/Modules/Elevation/helper-core.ts: what the helper leaves running
// when the client goes away, when it has nothing left to stay for, and what it
// holds back while the client is not keeping up. Processes and pseudo-terminals
// are recording fakes (test/helpers/elevation-helper-core-harness.js): nothing
// is started, as root or at all.

const { load, pipe, pty } = require('./helpers/elevation-helper-core-harness');

// How long a shell gets to go after its terminal has, before it is killed.
const GRACE_MS = 3000;

// --- The client going away ------------------------------------------------------

test('when the client goes, its terminals end with it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Ptys } = load();
  Helper.Handle(pty({ ID: 1 }));
  Helper.Handle(pty({ ID: 2, File: '/bin/zsh' }));
  Helper.Handle({ T: 'pause', ID: 1 });
  Helper.Disconnect();
  for (const Pty of Ptys) {
    // Hung up on, the way closing a terminal window does it.
    assert.deepEqual(Pty.killed, [undefined]);
    // One held back for a reader that has gone is let run to its end.
    assert.equal(Pty.flow.at(-1), 'resume');
  }
  assert.equal(Helper.IsIdle(), false, 'until they have really gone');
  Ptys[0].exit({ exitCode: 0, signal: 1 });
  Ptys[1].exit({ exitCode: 0, signal: 1 });
  assert.equal(Helper.IsIdle(), true);
});

test('a shell that ignores the hang-up is killed once the grace period is over', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const Platform of ['linux', 'darwin']) {
    const { Helper, Ptys } = load({ Platform });
    Helper.Handle(pty({ ID: 1 }));
    Helper.Handle(pty({ ID: 2 }));
    Helper.Handle(pty({ ID: 3 }));
    Helper.Disconnect();
    // The first goes when asked; the second takes its time; the third never does.
    Ptys[0].exit({ exitCode: 0, signal: 1 });
    t.mock.timers.tick(GRACE_MS - 1);
    Ptys[1].exit({ exitCode: 0, signal: 1 });
    assert.deepEqual(
      Ptys.map((Pty) => Pty.killed),
      [[undefined], [undefined], [undefined]],
      `${Platform}: nothing is killed before the grace period is over`
    );
    t.mock.timers.tick(1);
    assert.deepEqual(
      Ptys.map((Pty) => Pty.killed),
      [[undefined], [undefined], [undefined, 'SIGKILL']],
      Platform
    );
    // Once, not again and again.
    t.mock.timers.tick(GRACE_MS * 10);
    assert.deepEqual(Ptys[2].killed, [undefined, 'SIGKILL'], Platform);
  }
});

test('on Windows a closed terminal is closed: nothing follows it up', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Ptys } = load({
    Platform: 'win32',
    Identity: { Home: 'C:\\Users\\op', User: 'op', Shell: 'C:\\Windows\\System32\\cmd.exe' },
  });
  Helper.Handle(pty());
  Helper.Disconnect();
  t.mock.timers.tick(GRACE_MS * 10);
  assert.deepEqual(Ptys[0].killed, [undefined]);
});

test('when the client goes, the programs it started are left to finish', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Children[0].emit('spawn');
  Helper.Disconnect();
  t.mock.timers.tick(GRACE_MS * 10);
  // One of them may have started the show.
  assert.deepEqual(Children[0].killed, []);
  assert.deepEqual(Ptys[0].killed, [undefined, 'SIGKILL']);
  Ptys[0].exit({ exitCode: 0, signal: 9 });
  assert.equal(Helper.IsIdle(), false, 'the helper stays for as long as the program runs');

  // Its output is still read, so it never blocks on a full pipe.
  assert.equal(Children[0].stdout.listenerCount('data'), 1);
  assert.equal(Children[0].stderr.listenerCount('data'), 1);
  assert.doesNotThrow(() => {
    Children[0].stdout.emit('data', Buffer.from('still going\n'));
    Children[0].stderr.emit('data', Buffer.from('still going\n'));
  });
  Children[0].emit('exit', 0, null);
  assert.equal(Helper.IsIdle(), false);
  Children[0].emit('close', 0, null);
  assert.equal(Helper.IsIdle(), true);
});

test('with only programs running, the client going starts no clock at all', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Children } = load();
  Helper.Handle(pipe());
  Helper.Disconnect();
  t.mock.timers.tick(GRACE_MS * 10);
  assert.deepEqual(Children[0].killed, []);
  assert.equal(Helper.IsIdle(), false);
});

test('nothing is sent once the client has gone', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Sent, Logged, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Helper.Disconnect();
  Sent.length = 0;

  Children[0].emit('spawn');
  Children[0].stdout.emit('data', Buffer.from('out\n'));
  Children[0].stderr.emit('data', Buffer.from('err\n'));
  Children[0].emit('error', new Error('kill EPERM'));
  Children[0].emit('exit', 0, null);
  Children[0].emit('close', 0, null);
  Ptys[0].data('logout\r\n');
  Ptys[0].exit({ exitCode: 0, signal: 1 });
  t.mock.timers.tick(GRACE_MS * 10);
  // Not even an answer to a request it should never have been handed.
  Helper.Handle(pipe({ ID: 3, Args: 'not a list' }));

  assert.deepEqual(Sent, []);
  assert.deepEqual(Logged, [], 'and not sending is not a failure to log');
  assert.equal(Helper.IsIdle(), true);
});

test('nothing new is started once the client has gone', () => {
  const { Helper, Children, Ptys } = load();
  Helper.Disconnect();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  assert.equal(Children.length, 0);
  assert.equal(Ptys.length, 0);
  assert.equal(Helper.IsIdle(), true);
});

test('the client going twice is the client going once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Ptys } = load();
  Helper.Handle(pty());
  Helper.Disconnect();
  Helper.Disconnect();
  assert.deepEqual(Ptys[0].killed, [undefined]);
  t.mock.timers.tick(GRACE_MS);
  assert.deepEqual(Ptys[0].killed, [undefined, 'SIGKILL']);
});

// --- Whether there is anything left to stay for ---------------------------------

test('a helper with nothing started is idle', () => {
  const { Helper } = load();
  assert.equal(Helper.IsIdle(), true);
  Helper.Disconnect();
  assert.equal(Helper.IsIdle(), true);
});

test('a program keeps the helper busy until nothing holds its output open', () => {
  const { Helper, Children } = load();
  Helper.Handle(pipe());
  assert.equal(Helper.IsIdle(), false);
  Children[0].emit('spawn');
  assert.equal(Helper.IsIdle(), false);
  // It has ended, and something it started still has its pipes.
  Children[0].emit('exit', 0, null);
  assert.equal(Helper.IsIdle(), false);
  Children[0].emit('close', 0, null);
  assert.equal(Helper.IsIdle(), true);
});

test('the helper is idle only when everything it started has ended', () => {
  const { Helper, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Helper.Handle(pipe({ ID: 3 }));
  Children[0].emit('close', 0, null);
  assert.equal(Helper.IsIdle(), false);
  Ptys[0].exit({ exitCode: 0 });
  assert.equal(Helper.IsIdle(), false);
  Children[1].emit('close', 1, null);
  assert.equal(Helper.IsIdle(), true);
});

// --- A client that is not keeping up ---------------------------------------------
// What has been sent and not yet read waits in the helper's memory, and the
// helper runs as administrator: a program that prints without end must wait
// for the client, not fill that memory.

// A helper whose client says, with every message, whether it is keeping up.
function loadWithRoom() {
  const State = { Room: true, Sent: [] };
  const Loaded = load({
    Send: (Message) => {
      State.Sent.push(Message);
      return State.Room;
    },
  });
  return { ...Loaded, State };
}

test('when the client is not keeping up, nothing more is read until it has caught up', () => {
  const { Helper, Children, Ptys, State } = loadWithRoom();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Children[0].emit('spawn');
  Children[0].stdout.emit('data', Buffer.from('fine so far\n'));
  assert.deepEqual(Children[0].stdout.flow, []);
  assert.deepEqual(Ptys[0].flow, []);

  // This one is sent, and waits.
  State.Room = false;
  Children[0].stdout.emit('data', Buffer.from('too much\n'));
  assert.deepEqual(Children[0].stdout.flow, ['pause']);
  assert.deepEqual(Children[0].stderr.flow, ['pause']);
  assert.deepEqual(Ptys[0].flow, ['pause']);
  // What was already on its way out of the program still goes; nothing is
  // held twice.
  Children[0].stderr.emit('data', Buffer.from('and this\n'));
  assert.deepEqual(Children[0].stdout.flow, ['pause']);
  assert.equal(State.Sent.filter((Message) => Message.T === 'data').length, 3);

  // Something started meanwhile is held from the start.
  Helper.Handle(pipe({ ID: 3 }));
  assert.deepEqual(Children[1].stdout.flow, ['pause']);
  Helper.Handle(pty({ ID: 4 }));
  assert.deepEqual(Ptys[1].flow, ['pause']);

  State.Room = true;
  Helper.Drained();
  for (const Child of Children) {
    assert.deepEqual(Child.stdout.flow, ['pause', 'resume']);
    assert.deepEqual(Child.stderr.flow, ['pause', 'resume']);
  }
  for (const Pty of Ptys) assert.deepEqual(Pty.flow, ['pause', 'resume']);
  // Caught up once is caught up once.
  Helper.Drained();
  assert.deepEqual(Children[0].stdout.flow, ['pause', 'resume']);
});

test('a terminal the client itself is holding stays held when the helper has caught up', () => {
  const { Helper, Ptys, State } = loadWithRoom();
  Helper.Handle(pty({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  // The Live Terminal's own flow control: the first is held by the client.
  Helper.Handle({ T: 'pause', ID: 1 });
  assert.deepEqual(Ptys[0].flow, ['pause']);

  State.Room = false;
  Ptys[1].data('a screenful');
  // Let go by the client while nothing can be sent: it waits for that too.
  Helper.Handle({ T: 'pause', ID: 2 });
  Helper.Handle({ T: 'resume', ID: 2 });
  assert.equal(Ptys[1].flow.at(-1), 'pause');

  State.Room = true;
  Helper.Drained();
  assert.equal(Ptys[0].flow.at(-1), 'pause', 'still held: the client has not let it go');
  assert.equal(Ptys[1].flow.at(-1), 'resume');
  Helper.Handle({ T: 'resume', ID: 1 });
  assert.equal(Ptys[0].flow.at(-1), 'resume');
});

test('once the client has gone, programs are read to their end again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Children, State } = loadWithRoom();
  Helper.Handle(pipe({ ID: 1 }));
  State.Room = false;
  Children[0].stdout.emit('data', Buffer.from('held\n'));
  assert.deepEqual(Children[0].stdout.flow, ['pause']);

  // Nothing is sent any more, so nothing waits: a program the script started
  // may hold these pipes for the rest of the show, and must never block on
  // them.
  Helper.Disconnect();
  assert.deepEqual(Children[0].stdout.flow, ['pause', 'resume']);
  assert.deepEqual(Children[0].stderr.flow, ['pause', 'resume']);
  State.Sent.length = 0;
  Children[0].stdout.emit('data', Buffer.from('read and dropped\n'));
  assert.deepEqual(State.Sent, []);
  assert.deepEqual(Children[0].stdout.flow, ['pause', 'resume']);
});

test('a client that says nothing about keeping up is taken to be keeping up', () => {
  // `Send` answering nothing at all (as it did before there was anything to
  // answer) holds nothing back.
  const { Helper, Children } = load();
  Helper.Handle(pipe());
  Children[0].stdout.emit('data', Buffer.from('x'));
  assert.deepEqual(Children[0].stdout.flow, []);
});
