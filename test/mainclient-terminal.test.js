const test = require('node:test');
const assert = require('node:assert/strict');

const { boot } = require('./helpers/mainclient-harness');

// Covers how src/Modules/MainClient wires the Live Terminal to the server
// connection: when the server is told what this machine offers, how its
// requests reach the Terminal module, and that a session ends with the
// connection. The Terminal module itself is a recording stand-in here.

const calls = (Terminal, Name) => Terminal.Calls.filter((Call) => Call[0] === Name);

test('a server with the Live Terminal is told what this machine offers', async () => {
  const { socket, probes } = await boot();
  assert.match(socket.url, /^https:/);
  assert.deepEqual(
    socket.emitted('TerminalAvailability'),
    [],
    'not before the server says it knows'
  );
  probes[0]({ Deltas: true, Terminal: true });
  assert.deepEqual(socket.emitted('TerminalAvailability'), [
    [
      'TerminalAvailability',
      { Available: true, Reason: null, Shells: [{ ID: 'zsh', Label: 'zsh' }] },
    ],
  ]);
});

test('an older server never hears of it', async () => {
  const { socket, probes, broadcast } = await boot();
  probes[0]({ Deltas: true, ExecutionOutput: true });
  broadcast.emit('TerminalPreferenceChanged', false);
  assert.deepEqual(socket.emitted('TerminalAvailability'), []);
});

test('on a plain connection the server is told there is no terminal to be had', async () => {
  const { socket, probes } = await boot({ secure: false });
  assert.match(socket.url, /^http:/);
  probes[0]({ Deltas: true, Terminal: true });
  assert.deepEqual(socket.emitted('TerminalAvailability'), [
    ['TerminalAvailability', { Available: false, Reason: 'unencrypted', Shells: [] }],
  ]);
});

test('learning of another shell on this machine tells the server at once', async () => {
  const Shells = [{ ID: 'powershell', Label: 'PowerShell' }];
  const { socket, probes, broadcast } = await boot({
    terminal: { Availability: () => ({ Available: true, Reason: null, Shells: [...Shells] }) },
  });
  probes[0]({ Terminal: true });
  // The question that takes a moment to answer (is there a Linux under WSL).
  Shells.push({ ID: 'wsl', Label: 'WSL' });
  broadcast.emit('TerminalAvailabilityChanged');
  assert.deepEqual(
    socket.emitted('TerminalAvailability').map((Sent) => Sent[1].Shells.map((Shell) => Shell.ID)),
    [['powershell'], ['powershell', 'wsl']]
  );
});

test('changing the preference in the config window tells the server at once', async () => {
  let Allowed = true;
  const { socket, probes, broadcast } = await boot({
    terminal: {
      Availability: () =>
        Allowed
          ? { Available: true, Reason: null, Shells: [{ ID: 'zsh', Label: 'zsh' }] }
          : { Available: false, Reason: 'disabled', Shells: [] },
    },
  });
  probes[0]({ Terminal: true });
  Allowed = false;
  broadcast.emit('TerminalPreferenceChanged', false);
  assert.deepEqual(socket.emitted('TerminalAvailability').at(-1)[1], {
    Available: false,
    Reason: 'disabled',
    Shells: [],
  });
  assert.equal(socket.emitted('TerminalAvailability').length, 2);
});

test('an open request is answered with what the Terminal module decides, for this connection', async () => {
  const Opened = [];
  const { socket } = await boot({
    terminal: {
      Open: (Request, Encrypted, Sink) => {
        Opened.push({ Request, Encrypted, Sink });
        return { Ok: true, Shell: { ID: 'zsh', Label: 'zsh' } };
      },
    },
  });
  let Answer = null;
  socket.trigger('TerminalOpen', { SessionID: 't1', Cols: 80, Rows: 24 }, (Result) => {
    Answer = Result;
  });
  assert.deepEqual(Answer, { Ok: true, Shell: { ID: 'zsh', Label: 'zsh' } });
  assert.equal(Opened[0].Encrypted, true);
  assert.deepEqual(Opened[0].Request, { SessionID: 't1', Cols: 80, Rows: 24 });

  // What the session produces goes back on the same connection.
  Opened[0].Sink.Output('t1', 'hello');
  Opened[0].Sink.Exit('t1', { ExitCode: 0, Signal: null, Reason: null });
  assert.deepEqual(socket.emitted('TerminalOutput'), [['TerminalOutput', 't1', 'hello']]);
  assert.deepEqual(socket.emitted('TerminalExit'), [
    ['TerminalExit', 't1', { ExitCode: 0, Signal: null, Reason: null }],
  ]);

  // ...and nowhere once that connection has gone.
  socket.connected = false;
  Opened[0].Sink.Output('t1', 'late');
  assert.equal(socket.emitted('TerminalOutput').length, 1);

  // A request without an acknowledgement is still handled.
  assert.doesNotThrow(() => socket.trigger('TerminalOpen', { SessionID: 't2' }));
});

test('a request on a plain connection reaches the Terminal module as unencrypted', async () => {
  const Seen = [];
  const { socket } = await boot({
    secure: false,
    terminal: {
      Open: (_Request, Encrypted) => {
        Seen.push(Encrypted);
        return { Ok: false, Error: 'Live Terminal needs an encrypted connection' };
      },
    },
  });
  let Answer = null;
  socket.trigger('TerminalOpen', { SessionID: 't1', Cols: 80, Rows: 24 }, (Result) => {
    Answer = Result;
  });
  assert.deepEqual(Seen, [false]);
  assert.equal(Answer.Ok, false);
});

test('input, resize, acknowledgements and close are passed straight through', async () => {
  const { socket, Terminal } = await boot();
  socket.trigger('TerminalInput', 't1', 'ls\r');
  socket.trigger('TerminalResize', 't1', 120, 40);
  socket.trigger('TerminalAck', 't1', 4096);
  socket.trigger('TerminalClose', 't1');
  assert.deepEqual(calls(Terminal, 'Input'), [['Input', 't1', 'ls\r']]);
  assert.deepEqual(calls(Terminal, 'Resize'), [['Resize', 't1', 120, 40]]);
  assert.deepEqual(calls(Terminal, 'Ack'), [['Ack', 't1', 4096]]);
  assert.deepEqual(calls(Terminal, 'Close'), [['Close', 't1']]);
});

test('losing the server ends the session, and stops reporting to that connection', async () => {
  const { socket, probes, broadcast, Terminal } = await boot();
  probes[0]({ Terminal: true });
  socket.connected = false;
  socket.trigger('disconnect');
  assert.deepEqual(calls(Terminal, 'CloseAll'), [['CloseAll', 'client-disconnected']]);
  broadcast.emit('TerminalPreferenceChanged', true);
  assert.equal(socket.emitted('TerminalAvailability').length, 1);
});

test('stopping the client ends the session', async () => {
  const { Manager, Terminal } = await boot();
  await Manager.Terminate();
  assert.deepEqual(calls(Terminal, 'CloseAll').at(-1), ['CloseAll', 'client-disconnected']);
});
