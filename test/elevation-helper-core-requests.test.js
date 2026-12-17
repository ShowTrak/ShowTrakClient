const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/Modules/Elevation/helper-core.ts: stopping what the helper started
// (which signals are passed on, and that stopping is only asking), and what is
// and is not a request it acts on. Processes and pseudo-terminals are recording
// fakes (test/helpers/elevation-helper-core-harness.js): nothing is started, as
// root or at all.

const { kinds, load, pipe, pty } = require('./helpers/elevation-helper-core-harness');

// --- Stopping things ----------------------------------------------------------

test('a program is sent the signal asked for, when it is one of the four allowed', () => {
  const { Helper, Children } = load();
  Helper.Handle(pipe());
  for (const Signal of ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP']) {
    Helper.Handle({ T: 'kill', ID: 1, Signal });
  }
  assert.deepEqual(Children[0].killed, ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP']);
});

test('any other signal is not passed on: the program is just told to stop', () => {
  const { Helper, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  const Others = [undefined, null, 'SIGSTOP', 'SIGUSR1', 'SIGQUIT', 'sigkill', 'KILL', 9, 0, {}];
  for (const Signal of Others) {
    Helper.Handle({ T: 'kill', ID: 1, Signal });
    Helper.Handle({ T: 'kill', ID: 2, Signal });
  }
  Helper.Handle({ T: 'kill', ID: 1 });
  Helper.Handle({ T: 'kill', ID: 2 });
  const Plain = Array.from({ length: Others.length + 1 }, () => undefined);
  assert.deepEqual(Children[0].killed, Plain);
  assert.deepEqual(Ptys[0].killed, Plain);
});

test('a terminal on macOS and Linux is sent the allowed signals too', () => {
  for (const Platform of ['linux', 'darwin']) {
    const { Helper, Ptys } = load({ Platform });
    Helper.Handle(pty());
    for (const Signal of ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP']) {
      Helper.Handle({ T: 'kill', ID: 1, Signal });
    }
    assert.deepEqual(Ptys[0].killed, ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP'], Platform);
  }
});

test('a Windows terminal is closed, never signalled', () => {
  // A Windows pseudo-terminal takes no signals, and throws when handed one.
  const { Helper, Ptys, Children } = load({
    Platform: 'win32',
    Identity: { Home: 'C:\\Users\\op', User: 'op', Shell: 'C:\\Windows\\System32\\cmd.exe' },
  });
  Helper.Handle(pty({ ID: 1 }));
  Helper.Handle(pipe({ ID: 2, File: 'C:\\Show\\start.cmd' }));
  for (const Signal of ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP', 'SIGSTOP', undefined]) {
    Helper.Handle({ T: 'kill', ID: 1, Signal });
  }
  assert.deepEqual(
    Ptys[0].killed,
    Array.from({ length: 6 }, () => undefined)
  );
  // A program with pipes is Node's to stop, signal name and all.
  Helper.Handle({ T: 'kill', ID: 2, Signal: 'SIGKILL' });
  assert.deepEqual(Children[0].killed, ['SIGKILL']);
});

test('stopping is asking: the program is tracked until the system says it has gone', () => {
  const { Helper, Sent, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Sent.length = 0;
  Helper.Handle({ T: 'kill', ID: 1, Signal: 'SIGTERM' });
  Helper.Handle({ T: 'kill', ID: 2, Signal: 'SIGTERM' });
  assert.equal(Helper.IsIdle(), false);
  assert.deepEqual(Sent, [], 'nothing is reported that has not happened');
  // Still there to be told again.
  Helper.Handle({ T: 'kill', ID: 1, Signal: 'SIGKILL' });
  assert.deepEqual(Children[0].killed, ['SIGTERM', 'SIGKILL']);

  Children[0].emit('exit', null, 'SIGKILL');
  Children[0].emit('close', null, 'SIGKILL');
  Ptys[0].exit({ exitCode: 0, signal: 15 });
  assert.equal(Helper.IsIdle(), true);
});

// --- What is and is not a request ---------------------------------------------

test('a second request with a number already in use is ignored', () => {
  const { Helper, Sent, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pipe({ ID: 1, File: '/bin/other' }));
  Helper.Handle(pty({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Helper.Handle(pty({ ID: 2, File: '/bin/zsh' }));
  Helper.Handle(pipe({ ID: 2 }));
  assert.deepEqual(
    Children.map((Child) => Child.File),
    ['/usr/local/bin/start-show.sh']
  );
  assert.deepEqual(
    Ptys.map((Pty) => Pty.File),
    ['/bin/bash']
  );
  // The first of each is untouched, and nothing is said about the rest.
  assert.deepEqual(Sent, [{ T: 'started', ID: 2, Pid: Ptys[0].pid }]);
});

test('a number is free again once what had it has ended', () => {
  const { Helper, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Children[0].emit('exit', 0, null);
  // Something still holds its output open: not over yet.
  Helper.Handle(pipe({ ID: 1 }));
  assert.equal(Children.length, 1);
  Children[0].emit('close', 0, null);
  Helper.Handle(pipe({ ID: 1 }));
  assert.equal(Children.length, 2);

  Helper.Handle(pty({ ID: 2 }));
  Ptys[0].exit({ exitCode: 0 });
  Helper.Handle(pty({ ID: 2 }));
  assert.equal(Ptys.length, 2);
});

test('a request whose number is not a whole number is ignored', () => {
  const { Helper, Sent, Children, Ptys } = load();
  for (const ID of [undefined, null, '1', 1.5, NaN, Infinity, {}, [1]]) {
    Helper.Handle(pipe({ ID }));
    Helper.Handle(pty({ ID }));
  }
  assert.equal(Children.length, 0);
  assert.equal(Ptys.length, 0);
  assert.deepEqual(Sent, []);
  assert.equal(Helper.IsIdle(), true);
});

test('arguments that are not a list of text are answered with an error', () => {
  for (const Args of [undefined, null, '--now', 42, {}, ['--now', 7], [['--now']], [null]]) {
    const { Helper, Sent, Children, Ptys } = load();
    Helper.Handle(pipe({ ID: 1, Args }));
    Helper.Handle(pty({ ID: 2, Args }));
    assert.equal(Children.length + Ptys.length, 0, JSON.stringify(Args));
    assert.deepEqual(
      Sent.map((Message) => [Message.T, Message.ID]),
      [
        ['error', 1],
        ['error', 2],
      ],
      JSON.stringify(Args)
    );
    assert.match(Sent[0].Message, /arguments/i);
    assert.equal(Helper.IsIdle(), true);
  }
});

test('a request to start something that is neither kind is answered with an error', () => {
  for (const Kind of [undefined, null, 'shell', 'PTY', 'Pipe', 1]) {
    const { Helper, Sent, Children, Ptys } = load();
    Helper.Handle(pipe({ ID: 8, Kind }));
    assert.equal(Children.length + Ptys.length, 0, String(Kind));
    assert.deepEqual(kinds(Sent), ['error'], String(Kind));
    assert.equal(Sent[0].ID, 8);
  }
});

test('what is not a message at all is passed over without a word', () => {
  const { Helper, Sent, Children, Ptys } = load();
  assert.doesNotThrow(() => {
    for (const Message of [
      undefined,
      null,
      'spawn',
      42,
      [],
      {},
      { T: 'challenge', Nonce: 'ab', Version: 1 },
      { T: 'welcome', Proof: 'ab' },
      { T: 'something-new' },
      { T: 'something-new', ID: 1 },
      { ID: 1 },
    ]) {
      Helper.Handle(Message);
    }
  });
  assert.equal(Children.length + Ptys.length, 0);
  assert.deepEqual(Sent, []);
});

test('a client that cannot be written to is logged, and the work goes on', () => {
  const { Helper, Logged, Children } = load({
    Send() {
      throw new Error('write EPIPE');
    },
  });
  Helper.Handle(pipe());
  assert.doesNotThrow(() => {
    Children[0].emit('spawn');
    Children[0].stdout.emit('data', Buffer.from('still running\n'));
    Children[0].emit('exit', 0, null);
    Children[0].emit('close', 0, null);
  });
  assert.equal(Logged.length, 4);
  for (const Line of Logged) assert.match(Line, /write EPIPE/);
  assert.equal(Helper.IsIdle(), true);
});
