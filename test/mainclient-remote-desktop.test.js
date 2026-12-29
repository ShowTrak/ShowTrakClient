const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks, createNoRemoteDesktop } = require('./test-helpers');
const { boot, createSocket, settle, PINNED } = require('./helpers/mainclient-harness');

// Covers how src/Modules/MainClient wires Remote Desktop to the server connection:
// when the server is told what this machine offers, how its requests reach the
// module, and that a session ends with the connection. The module itself is a
// recording stand-in here.

const DIST = path.join(__dirname, '..', 'dist', 'Modules', 'MainClient');
const AVAILABLE = {
  Available: true,
  Reason: null,
  Control: true,
  ControlReason: null,
  SecureDesktop: null,
};

/** The registration on its own: what is asked of the module, and what goes back. */
function register({ Trust = PINNED, Secure = true, Current = true, ...Remote } = {}) {
  const RemoteDesktop = createNoRemoteDesktop({
    Availability: (Encrypted) => ({ ...AVAILABLE, Available: Encrypted }),
    ...Remote,
  });
  const { RegisterRemoteDesktop } = loadWithMocks(path.join(DIST, 'remote-desktop.js'), {
    '../RemoteDesktop': RemoteDesktop,
  });
  const Socket = createSocket();
  const { ReportRemoteDesktop } = RegisterRemoteDesktop({
    Socket,
    Secure,
    Trust,
    IP: '10.0.0.9',
    Port: 3000,
    IsCurrent: () => Current,
  });
  return { RemoteDesktop, Socket, ReportRemoteDesktop };
}

test('a session is opened towards the server that asked, held to its certificate', () => {
  let sink;
  const { Socket } = register({
    Open: (Request, Endpoint, Sink) => {
      assert.deepEqual(Request, { SessionID: 'r1' });
      assert.deepEqual(Endpoint, { Address: '10.0.0.9', Port: 3000, Certificate: 'pem' });
      sink = Sink;
      return { Ok: true };
    },
  });
  const Answers = [];
  Socket.trigger('RemoteDesktopOpen', { SessionID: 'r1' }, (Answer) => Answers.push(Answer));
  assert.deepEqual(Answers, [{ Ok: true }]);
  sink.Exit('r1', { Reason: 'closed', Error: null });
  assert.deepEqual(Socket.emitted('RemoteDesktopExit'), [
    ['RemoteDesktopExit', 'r1', { Reason: 'closed', Error: null }],
  ]);
  Socket.connected = false;
  sink.Exit('r1', { Reason: 'closed', Error: null });
  assert.equal(Socket.emitted('RemoteDesktopExit').length, 1, 'nobody is there to be told');
});

test('an unencrypted connection has no certificate to hold a session to', () => {
  const { Socket, RemoteDesktop } = register({ Trust: null, Secure: false });
  Socket.trigger('RemoteDesktopOpen', {}, () => {});
  assert.equal(RemoteDesktop.Calls[0][2].Certificate, null);
});

test('something going wrong is an answer, never silence', async () => {
  const { Socket } = register({
    Open: () => {
      throw new Error('no screen');
    },
    Still: async () => {
      throw new Error('no picture');
    },
  });
  const Answers = [];
  Socket.trigger('RemoteDesktopOpen', {}, (Answer) => Answers.push(Answer));
  Socket.trigger('RemoteDesktopStill', {}, (Answer) => Answers.push(Answer));
  await settle();
  assert.deepEqual(Answers, [
    { Ok: false, Error: 'no screen' },
    { Ok: false, Error: 'no picture' },
  ]);
});

test('closing and stills reach the module', async () => {
  const { Socket, RemoteDesktop } = register();
  Socket.trigger('RemoteDesktopClose', 'r1');
  Socket.trigger('RemoteDesktopStill', { Display: { ScreenNumber: 1 } });
  assert.deepEqual(RemoteDesktop.Calls, [['Close', 'r1']], 'a still nobody waits for is not taken');
  Socket.trigger('RemoteDesktopStill', { Display: { ScreenNumber: 1 } }, () => {});
  assert.deepEqual(RemoteDesktop.Calls.at(-1), ['Still', { Display: { ScreenNumber: 1 } }, true]);
});

test('a connection that was replaced reports nothing', () => {
  const { Socket, ReportRemoteDesktop } = register({ Current: false });
  ReportRemoteDesktop();
  assert.deepEqual(Socket.emitted('RemoteDesktopAvailability'), []);
});

// ---- On the whole client ------------------------------------------------------------

const remoteDesktop = { Availability: () => AVAILABLE };
const KNOWS = { Deltas: true, RemoteDesktop: true };
const reports = (socket) => socket.emitted('RemoteDesktopAvailability');

test('a server that can show screens is told what this machine offers, and of changes', async () => {
  const { socket, probes, broadcast } = await boot({ remoteDesktop });
  assert.deepEqual(reports(socket), [], 'not before the server says it knows');
  probes[0](KNOWS);
  assert.deepEqual(reports(socket), [['RemoteDesktopAvailability', AVAILABLE]]);
  broadcast.emit('RemoteDesktopChanged');
  assert.equal(reports(socket).length, 2);
});

test('an older server never hears of it', async () => {
  const { socket, probes, broadcast } = await boot({ remoteDesktop });
  probes[0]({ Deltas: true, Terminal: true });
  broadcast.emit('RemoteDesktopChanged');
  assert.deepEqual(reports(socket), []);
});

test('a session ends with the connection, and nothing more is reported on it', async () => {
  const { socket, probes, broadcast, RemoteDesktop } = await boot({ remoteDesktop });
  probes[0](KNOWS);
  socket.trigger('disconnect', 'transport close');
  assert.deepEqual(RemoteDesktop.Calls, [['CloseAll', 'client-disconnected']]);
  broadcast.emit('RemoteDesktopChanged');
  assert.equal(reports(socket).length, 1);
});

test('and with the client letting go of the server', async () => {
  const { Manager, RemoteDesktop } = await boot({ remoteDesktop });
  await Manager.Terminate();
  await settle();
  assert.deepEqual(RemoteDesktop.Calls[0], ['CloseAll', 'client-disconnected']);
});
