const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { WebSocketServer } = require('ws');

const { createSelfSigned } = require('./helpers/self-signed');

// Covers src/Modules/RemoteDesktop/host/session.ts, the capture host's side of the
// stream, against a real encrypted WebSocket. The screen and the program that
// replays input are stand-ins.

const { HostSession, PackFrame } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'RemoteDesktop', 'host', 'session.js')
);

const IDENTITY = createSelfSigned();
const TOKEN = 'cd'.repeat(32);

async function until(Check, What) {
  const Deadline = Date.now() + 5000;
  while (!Check()) {
    if (Date.now() > Deadline) throw new Error(`Timed out waiting for ${What}`);
    await new Promise((Resolve) => setTimeout(Resolve, 2));
  }
}

async function start(t, Options = {}) {
  const { certificate = IDENTITY.Certificate, Limits, refuse = null, port = null } = Options;
  Options.LetGo ??= Promise.resolve();
  const Server = https.createServer({ key: IDENTITY.PrivateKey, cert: IDENTITY.Certificate });
  const Peers = new WebSocketServer({ noServer: true });
  const S = { said: [], frames: [], pings: 0, peer: null, headers: null, code: null };
  Server.on('upgrade', (Request, Socket, Head) => {
    S.headers = Request.headers;
    if (refuse) return Socket.end(`HTTP/1.1 ${refuse} No\r\nConnection: close\r\n\r\n`);
    return Peers.handleUpgrade(Request, Socket, Head, (Peer) => {
      S.peer = Peer;
      Peer.on('ping', () => (S.pings += 1));
      Peer.on('close', (Code) => (S.code = Code));
      Peer.on('message', (Data, IsBinary) =>
        IsBinary ? S.frames.push(Data) : S.said.push(JSON.parse(Data))
      );
    });
  });
  await new Promise((Resolve) => Server.listen(0, '127.0.0.1', Resolve));
  const Page = { sent: [], closed: 0 };
  const Control = { calls: [], tell: null };
  const Told = [];
  let done = 0;
  const Session = new HostSession({
    Start: {
      t: 'start',
      url: `wss://127.0.0.1:${port ?? Server.address().port}/remote-desktop/stream`,
      token: TOKEN,
      certificate,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      preset: 'balanced',
      allowControl: true,
      display: '1',
    },
    Screen: { Width: 1920, Height: 1080 },
    OpenPicture: (OnMessage) => {
      Page.say = OnMessage;
      return { Send: (Message) => Page.sent.push(Message), Close: () => (Page.closed += 1) };
    },
    OpenControl: (Tell) => {
      Control.tell = Tell;
      return Object.fromEntries(
        ['Set', 'Allow', 'Input', 'End'].map((Name) => [
          Name,
          (...Args) => {
            Control.calls.push([Name, ...Args]);
            return Name === 'End' ? Options.LetGo : undefined;
          },
        ])
      );
    },
    Tell: (Message) => Told.push(Message),
    Done: () => (done += 1),
    Limits,
  });
  t.after(() => {
    Session.End('closed');
    Peers.close();
    Server.closeAllConnections();
    Server.close();
  });
  const connected = () => until(() => Told.some((Entry) => Entry.t === 'connected'), 'connection');
  const ended = () => until(() => done > 0, 'the end');
  const say = (Message) => S.peer.send(JSON.stringify(Message));
  const exit = () => Told.filter((Entry) => Entry.t === 'exit');
  return { S, Session, Page, Control, Told, connected, ended, say, exit, count: () => done };
}

const frame = (Seq, Overrides = {}) => ({
  t: 'frame',
  Frame: { Seq, Key: Seq === 1, Timestamp: 1000 * Seq, Data: new Uint8Array([0, 0, 0, 1, Seq]) },
  ...Overrides,
});

test('a frame is 16 bytes about it and then the H.264', () => {
  const Packed = PackFrame({
    Seq: 0x01020304,
    Key: true,
    Timestamp: 1_798_000_000_123_456,
    Data: new Uint8Array([9, 8, 7]),
  });
  assert.equal(Packed.subarray(0, 8).toString('hex'), '0101000001020304');
  assert.equal(Packed.readBigUInt64BE(8), 1_798_000_000_123_456n);
  assert.deepEqual([...Packed.subarray(16)], [9, 8, 7]);
});

test('it shows its token, says what it will send, sends it, and passes acknowledgements on', async (t) => {
  const H = await start(t);
  H.Page.say({ t: 'ready' });
  await H.connected();
  assert.equal(H.S.headers.authorization, `Bearer ${TOKEN}`);
  await until(() => H.Page.sent.length > 0, 'the settings');
  assert.deepEqual(H.Page.sent[0].Settings.Codec, 'avc1.640028');
  H.Page.say({
    t: 'configured',
    Configured: {
      Codec: 'avc1.640028',
      Width: 1920,
      Height: 1080,
      Encoder: 'OpenH264',
      Hardware: false,
    },
  });
  H.Page.say(frame(1));
  H.Page.say(frame(2));
  await until(() => H.S.frames.length === 2, 'two frames');
  assert.equal(H.S.said[0].type, 'config');
  assert.equal(H.S.said[0].screenWidth, 1920);
  assert.equal(H.S.frames[0][1] & 1, 1);
  assert.equal(H.S.frames[1][1] & 1, 0);
  const progress = () => H.Page.sent.filter((Message) => Message.t === 'progress').at(-1);
  await until(() => progress()?.Written === 2, 'both written');
  H.say({ type: 'ack', seq: 1 });
  await until(() => progress().Acknowledged === 1, 'the first acknowledged');
  // More than was ever sent would let everything after it through.
  H.say({ type: 'ack', seq: 900 });
  await until(() => progress().Acknowledged === 2, 'no more than was sent');
});

test('the capture starts before the server is there, and what it makes is said once it is', async (t) => {
  const H = await start(t);
  const Configured = { Codec: 'avc1.640028', Width: 1920, Height: 1080, Encoder: 'OpenH264' };
  H.Page.say({ t: 'ready' });
  H.Page.say({ t: 'configured', Configured: { ...Configured, Hardware: false } });
  assert.deepEqual(
    H.Page.sent.map((Message) => Message.t),
    ['settings'],
    'no frame may come yet'
  );
  await H.connected();
  await until(() => H.S.said.length > 0, 'the configuration');
  assert.deepEqual([H.S.said.length, H.S.said[0].type], [1, 'config']);
  assert.equal(H.Page.sent.at(-1).t, 'open');
});

test('what the server asks for reaches the picture and the control', async (t) => {
  const H = await start(t);
  H.Page.say({ t: 'ready' });
  await H.connected();
  H.say({ type: 'preset', preset: 'low' });
  H.say({ type: 'preset', preset: 'everything' });
  for (const fps of [0.5, 0.5, 0, 'fast', null]) H.say({ type: 'rate', fps });
  H.say({ type: 'rate' });
  H.say({ type: 'keyframe' });
  H.say({ type: 'control', on: true });
  H.say({ type: 'input', events: [{ t: 'm', x: 0, y: 0 }] });
  H.say({ type: 'from-a-newer-server' });
  H.S.peer.send('not json');
  H.S.peer.send(Buffer.from([1, 2, 3]));
  H.say({ type: 'control', on: false });
  await until(() => H.Control.calls.length === 3, 'control');
  assert.deepEqual(H.Control.calls, [
    ['Set', true],
    ['Input', [{ t: 'm', x: 0, y: 0 }]],
    ['Set', false],
  ]);
  assert.deepEqual(
    H.Page.sent.map((Message) => Message.Settings?.Width ?? Message.Fps ?? Message.t),
    [1920, 'open', 1280, 0.5, 'rate', 'keyframe']
  );
  H.Session.AllowControl(false);
  assert.deepEqual(H.Control.calls.at(-1), ['Allow', false]);
  H.Control.tell(false, 'view-only');
  await until(() => H.S.said.length > 0, 'the answer');
  assert.deepEqual(H.S.said.at(-1), { type: 'control', on: false, reason: 'view-only' });
});

test('told to stop, it says goodbye and lets go of everything once', async (t) => {
  const H = await start(t);
  await H.connected();
  H.Session.End('disabled');
  H.Session.End('failed', 'too late');
  await H.ended();
  await until(() => H.S.code !== null, 'the close');
  assert.deepEqual(H.S.said, [{ type: 'bye', reason: 'disabled', error: null }]);
  assert.equal(H.S.code, 1000);
  assert.deepEqual(H.exit(), [{ t: 'exit', reason: 'disabled', error: null }]);
  assert.equal(H.Page.closed, 1);
  assert.deepEqual(H.Control.calls, [['End']]);
  assert.equal(H.count(), 1);
});

test('it is not over before the program that replays input is gone', async (t) => {
  let Gone;
  const LetGo = new Promise((Resolve) => (Gone = Resolve));
  const H = await start(t, { LetGo });
  await H.connected();
  H.Session.End('closed');
  await until(() => H.exit().length > 0, 'the last word');
  await new Promise((Resolve) => setTimeout(Resolve, 20));
  assert.equal(H.count(), 0);
  Gone();
  await H.ended();
});

test('the server ends it: by asking, by closing, or by being gone', async (t) => {
  for (const [Act, Reason] of [
    [(H) => H.say({ type: 'stop' }), 'closed'],
    [(H) => H.S.peer.close(1000), 'closed'],
    [(H) => H.S.peer.terminate(), 'failed'],
  ]) {
    const H = await start(t);
    await H.connected();
    await until(() => H.S.peer, 'the peer');
    Act(H);
    await H.ended();
    assert.equal(H.exit()[0].reason, Reason, String(Act));
  }
});

test('any other certificate than the pinned one is not talked to', async (t) => {
  const H = await start(t, { certificate: createSelfSigned().Certificate });
  await H.ended();
  assert.equal(H.S.headers, null, 'the token was never sent');
  assert.equal(H.exit()[0].reason, 'failed');
  assert.ok(!H.Told.some((Entry) => Entry.t === 'connected'));
});

test('a refused token is said to be a refusal', async (t) => {
  const H = await start(t, { refuse: 401 });
  await H.ended();
  assert.match(H.exit()[0].error, /refused.*401/);
});

test('a server that takes the connection and never answers is given up on in time', async (t) => {
  // It never says a word, not even that it speaks TLS.
  const Mute = net.createServer(() => {});
  const Held = [];
  Mute.on('connection', (Connection) => Held.push(Connection.on('error', () => {})));
  await new Promise((Resolve) => Mute.listen(0, '127.0.0.1', Resolve));
  t.after(() => {
    for (const Connection of Held) Connection.destroy();
    Mute.close();
  });
  const Since = Date.now();
  const H = await start(t, { Limits: { ConnectMs: 300 }, port: Mute.address().port });
  await H.ended();
  assert.ok(Date.now() - Since < 550, 'once, not for each step of connecting');
  assert.deepEqual(H.exit(), [{ t: 'exit', reason: 'failed', error: 'The server did not answer' }]);
  assert.equal(H.Page.closed, 1, 'and nothing is captured any more');
});

test('a server that goes quiet is given up on, and one that answers is not', async (t) => {
  const Limits = { PingEveryMs: 20, SilenceMs: 150 };
  const H = await start(t, { Limits });
  await H.connected();
  await until(() => H.S.pings > 12, 'a dozen pings, longer than the silence allowed');
  assert.deepEqual(H.exit(), []);
  H.S.peer._socket.pause();
  await H.ended();
  assert.match(H.exit()[0].error, /stopped answering/);
});

test('a screen that gives no picture is an error, not a black window for ever', async (t) => {
  const H = await start(t, { Limits: { FirstPictureMs: 30 } });
  await H.connected();
  await H.ended();
  assert.match(H.exit()[0].error, /no picture/);
  const Working = await start(t, { Limits: { FirstPictureMs: 30 } });
  await Working.connected();
  Working.Page.say(frame(1));
  await new Promise((Resolve) => setTimeout(Resolve, 60));
  assert.deepEqual(Working.exit(), []);
});

test('a capture that fails ends the session with what it said', async (t) => {
  const H = await start(t);
  await H.connected();
  H.Page.say({ t: 'failed', Error: 'The capture ended: the system stopped it' });
  await H.ended();
  assert.equal(H.S.said.at(-1).type, 'bye');
  assert.match(H.exit()[0].error, /the system stopped it/);
});

test('the client hears what the connection has carried, while it grows and at the end', async (t) => {
  const H = await start(t, { Limits: { TrafficEveryMs: 20 } });
  await H.connected();
  const told = () => H.Told.filter((Entry) => Entry.t === 'traffic');
  await until(() => told().length > 0, 'the first words');
  H.Page.say({ t: 'ready' });
  const Data = new Uint8Array(300_000);
  H.Page.say({ t: 'frame', Frame: { Seq: 1, Key: true, Timestamp: 1, Data } });
  await until(() => told().at(-1).sent > 300_000, 'the picture');
  H.say({ type: 'rate', fps: 5, padding: 'x'.repeat(50_000) });
  await until(() => told().at(-1).received > 50_000, 'what the server says');

  // Nothing more goes over it, so nothing more is said.
  const Count = told().length;
  await new Promise((Resolve) => setTimeout(Resolve, 100));
  assert.equal(told().length, Count);

  H.Page.say({ t: 'frame', Frame: { Seq: 2, Key: false, Timestamp: 2, Data } });
  H.Session.End('closed');
  await H.ended();
  assert.ok(told().at(-1).sent > 600_000, 'the last of it is not lost');
  assert.equal(H.Told.at(-1).t, 'exit');
  const Totals = told().map((Entry) => Entry.sent);
  assert.deepEqual(
    Totals,
    [...Totals].sort((A, B) => A - B)
  );
});
