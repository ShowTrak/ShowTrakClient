const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { duplexPair } = require('node:stream');

// src/Modules/FileTransfer: what this client takes part in, what the server can ask of
// it, and what it does with files once they are here. The server is the shared engine at
// the other end of a stream in memory; the files are real.

const {
  loadWithMocks,
  createFilePreference,
  createSilentLogger,
  createNoRemoteDesktop,
} = require('./test-helpers');
const { boot, settle } = require('./helpers/mainclient-harness');

const DIST = path.join(__dirname, '..', 'dist', 'Modules');
const ENGINE = require.resolve('@showtrak/protocol/file-transfer');
const Engine = require(ENGINE);
const ON_LINUX = process.platform === 'linux';
const ENDPOINT = { Address: '10.0.0.9', Port: 3000, Certificate: 'pem' };

/** Put this in the place of a module for as long as the test runs. */
function standIn(t, File, exports) {
  const Before = require.cache[File];
  require.cache[File] = { id: File, filename: File, loaded: true, exports };
  t.after(() => {
    if (Before) require.cache[File] = Before;
    else delete require.cache[File];
  });
}

function rig(t, { allows = (Direction, Encrypted) => Encrypted } = {}) {
  const Work = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-'));
  const state = { dialled: [], shown: [], allows, cannotOpen: '', on: true };
  const Servers = new Map();
  /** The server's end of a transfer, taken along from one connection to the next. */
  const serve = (Token, End) => Servers.set(Token, End);
  standIn(t, ENGINE, {
    ...Engine,
    TemporaryPlace: () => ({
      Folder: null,
      Disk: Work,
      async Open() {
        this.Folder = path.join(Work, 'received');
        fs.mkdirSync(this.Folder);
        return this.Folder;
      },
      Keep: async () => {},
      async Discard() {
        fs.rmSync(this.Folder, { recursive: true });
      },
    }),
    DialFileStream: async (Options) => {
      state.dialled.push(Options);
      const End = Servers.get(Options.Token);
      if (!End) throw new Error('The server refused the connection (401)');
      const [Ours, Theirs] = duplexPair();
      End.Attach(Theirs);
      state.stream = Ours;
      return Ours;
    },
  });
  standIn(t, require.resolve('electron'), {
    shell: {
      showItemInFolder: (File) => state.shown.push(['reveal', File]),
      openPath: async (File) => (state.shown.push(['open', File]), state.cannotOpen),
    },
  });
  const { Manager } = loadWithMocks(path.join(DIST, 'FileTransfer', 'index.js'), {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    './preference': createFilePreference({ IsAllowed: () => state.on }),
    '../ServerTrust/pinned-tls': { PinnedTls: (Certificate) => ({ pinned: Certificate }) },
  });
  Manager.AddPurpose('remote-desktop', (...Args) => state.allows(...Args));
  t.after(() => {
    Manager.CloseAll();
    fs.rmSync(Work, { recursive: true, force: true });
  });
  const start = (More = {}) =>
    Manager.Start(
      {
        TransferID: 't1',
        Token: 'first',
        Purpose: 'remote-desktop',
        Direction: 'to-client',
        WhenDone: 'reveal',
        ...More,
      },
      ENDPOINT
    );
  const file = (Name, Text = Name) => {
    const File = path.join(Work, Name);
    fs.mkdirSync(path.dirname(File), { recursive: true });
    fs.writeFileSync(File, Text);
    return File;
  };
  /** Send these from the server. `Outcome` settles when it is over there. */
  const sender = async (...Sources) => {
    let Ended;
    const Outcome = new Promise((Done) => (Ended = Done));
    const End = new Engine.FileSender(await Engine.ScanSources(Sources), { OnEnd: Ended });
    return { End, Outcome };
  };
  return { Manager, Work, state, serve, start, file, sender };
}

const soon = async (Is) => {
  for (let Tries = 0; Tries < 300 && !Is(); Tries++) await new Promise((Go) => setTimeout(Go, 10));
  assert.ok(Is());
};

test('what it takes part in is asked of its purposes every time', (t) => {
  const { Manager, state } = rig(t);
  assert.deepEqual(Manager.Availability(false), { Offers: [] });
  assert.deepEqual(Manager.Availability(true), {
    Offers: [{ Purpose: 'remote-desktop', Directions: ['to-client', 'to-server'] }],
  });
  state.allows = (Direction) => Direction === 'to-client';
  assert.deepEqual(Manager.Availability(true).Offers[0].Directions, ['to-client']);
});

test('with File Management off it takes part in nothing, and says so', (t) => {
  const H = rig(t);
  H.state.on = false;
  assert.deepEqual(H.Manager.Availability(true), { Disabled: true, Offers: [] });
  // Whatever the server was told before.
  assert.deepEqual(H.start(), { Ok: false, Error: 'This client does not allow it.', Final: true });
  assert.equal(H.state.dialled.length, 0);
});

test('File Management is off until switched on, and the choice persists', (t) => {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const Said = [];
  const { Preference } = loadWithMocks(path.join(DIST, 'FileTransfer', 'preference.js'), {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../AppData': { Manager: { GetProfileDirectory: () => Dir } },
    '../Broadcast': { Manager: { emit: (Event) => Said.push([Event, Preference.IsAllowed()]) } },
  });
  const File = path.join(Dir, 'FileManagement.json');
  assert.equal(Preference.IsAllowed(), false);
  for (const Damaged of ['', '{', 'null', '{}', '{"Allowed":"yes"}']) {
    fs.writeFileSync(File, Damaged);
    assert.equal(Preference.IsAllowed(), false, Damaged);
  }
  assert.equal(Preference.SetAllowed(false), false);
  assert.equal(Preference.IsAllowed(), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(File, 'utf8')), { Allowed: false });
  assert.equal(Preference.SetAllowed(true), true);
  assert.deepEqual(Said, [
    ['FileManagementChanged', false],
    ['FileManagementChanged', true],
  ]);
  Preference.Reset();
  assert.equal(fs.existsSync(File), false);
  assert.equal(Preference.IsAllowed(), false, 'a factory reset switches it off');
});

test('files come only to a client whose screen can be controlled, and none leave it', () => {
  const Added = [];
  let Can = { Available: true, Control: true };
  const { AddPurposes } = loadWithMocks(path.join(DIST, 'FileTransfer', 'purposes.js'), {
    '../RemoteDesktop': createNoRemoteDesktop({ Availability: () => Can }),
    './index': { Manager: { AddPurpose: (...Args) => Added.push(Args) } },
  });
  AddPurposes();
  const [[Name, Allows]] = Added;
  assert.equal(Name, 'remote-desktop');
  assert.equal(Allows('to-client', true), true);
  assert.equal(Allows('to-server', true), false);
  Can = { Available: true, Control: false };
  assert.equal(Allows('to-client', true), false);
  Can = { Available: false, Control: true };
  assert.equal(Allows('to-client', true), false);
});

test('files are received and shown, over a connection held to the certificate', async (t) => {
  const H = rig(t);
  const { End, Outcome } = await H.sender(H.file('sent/show.txt'));
  H.serve('first', End);
  assert.deepEqual(H.start(), { Ok: true });
  assert.equal((await Outcome).Ok, true);
  const Arrived = path.join(H.Work, 'received', 'show.txt');
  assert.equal(fs.readFileSync(Arrived, 'utf8'), 'sent/show.txt');
  await soon(() => H.state.shown.length);
  const Shown = ON_LINUX ? ['open', path.dirname(Arrived)] : ['reveal', Arrived];
  assert.deepEqual(H.state.shown, [Shown]);
  const { Address, Port, Tls } = H.state.dialled[0];
  assert.deepEqual([Address, Port, Tls], ['10.0.0.9', 3000, { pinned: 'pem' }]);
});

test('what is done with them: opened, shown in their folder, or nothing', async (t) => {
  const { Show } = require(path.join(DIST, 'FileTransfer', 'when-done.js'));
  const H = rig(t);
  const One = { Folder: '/f', Only: { Path: '/f/a.wav', IsFile: true } };
  const Dir = { Folder: '/f', Only: { Path: '/f/show', IsFile: false } };
  const Many = { Folder: '/f', Only: null };
  const shown = async (...Args) => {
    H.state.shown.length = 0;
    await Show(...Args);
    return H.state.shown.slice();
  };
  const Platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', Platform));
  for (const value of ['darwin', 'win32', 'linux']) {
    Object.defineProperty(process, 'platform', { ...Platform, value });
    H.state.cannotOpen = '';
    // Electron opens the wrong folder on some Linux desktops.
    const revealed = (File) => (value === 'linux' ? ['open', '/f'] : ['reveal', File]);
    assert.deepEqual(await shown('reveal', One), [revealed('/f/a.wav')]);
    assert.deepEqual(await shown('reveal', Many), [['open', '/f']]);
    assert.deepEqual(await shown('open', One), [['open', '/f/a.wav']]);
    assert.deepEqual(await shown('open', Dir), [revealed('/f/show')], 'a folder is not run');
    assert.deepEqual(await shown('open', Many), [['open', '/f']]);
    assert.deepEqual(await shown('nothing', One), []);
    H.state.cannotOpen = 'No program for it';
    await Show('open', One).catch(() => {});
    assert.deepEqual(H.state.shown.slice(-1), [revealed('/f/a.wav')]);
    await assert.rejects(Show('reveal', Many), /No program/);
  }
});

test('after a lost connection the same transfer goes on, and is shown once', async (t) => {
  const H = rig(t);
  const { End, Outcome } = await H.sender(H.file('big.bin', Buffer.alloc(24 << 20, 'x')));
  H.serve('first', End);
  H.serve('second', End);
  H.start();
  await soon(() => H.state.stream);
  let Left = 4 << 20;
  const Cut = H.state.stream;
  Cut.on('data', (Chunk) => {
    if ((Left -= Chunk.length) <= 0) Cut.destroy();
  });
  await soon(() => Cut.destroyed);
  assert.deepEqual(H.start({ Token: 'second', Resume: true }), { Ok: true });
  assert.equal((await Outcome).Ok, true);
  assert.equal(fs.statSync(path.join(H.Work, 'received', 'big.bin')).size, 24 << 20);
  await soon(() => H.state.shown.length);
  assert.equal(H.state.shown.length, 1);
});

test('one that is over is remembered for as long as the server asks', async (t) => {
  const H = rig(t);
  const Waits = [];
  const Real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (Fn, Ms, ...Args) => {
    Waits.push(Ms);
    return Real(Fn, Ms, ...Args);
  });
  const { End, Outcome } = await H.sender(H.file('a.txt'));
  H.serve('first', End);
  H.start();
  await Outcome;
  await soon(() => H.state.shown.length);
  assert.ok(Waits.filter((Ms) => Ms > 600_000).length >= 2, 'once waiting, and once over');
  assert.ok(!Waits.some((Ms) => Ms > 30_000 && Ms <= 600_000));
});

test('what is refused, and whether asking again would help', async (t) => {
  const H = rig(t);
  const refused = (More) => {
    const Answer = H.start(More);
    assert.equal(Answer.Ok, false);
    assert.equal(Answer.Final, true);
    return Answer.Error;
  };
  assert.match(refused({ TransferID: 7 }), /not a file transfer/);
  assert.match(refused({ Purpose: 'backup' }), /does not allow/);
  assert.match(refused({ WhenDone: 'print' }), /cannot be done/);
  assert.match(refused({ Resume: true }), /was restarted/);
  for (const Sources of [undefined, [], ['a.txt'], [path.resolve('/a'), 7]]) {
    assert.match(refused({ Direction: 'to-server', Sources }), /nothing to send/);
  }
  const Plain = H.Manager.Start(
    { TransferID: 't1', Token: 'x', Purpose: 'remote-desktop', Direction: 'to-client' },
    { ...ENDPOINT, Certificate: null }
  );
  assert.equal(Plain.Ok, false, 'not without encryption');
  assert.deepEqual(H.state.dialled, []);
  for (let Number = 1; Number <= 8; Number++) {
    assert.equal(H.start({ TransferID: `n${Number}` }).Ok, true);
  }
  assert.match(refused({ TransferID: 'n9' }), /Too many/);
});

test('one that is cancelled, or not allowed any more, leaves nothing', async (t) => {
  for (const [End, Code] of [
    [({ Manager }) => Manager.Cancel('t1'), 'cancelled'],
    [
      ({ Manager, state }) => {
        state.allows = () => false;
        Manager.Recheck();
      },
      'refused',
    ],
    [
      ({ Manager, state }) => {
        state.on = false;
        Manager.Recheck();
      },
      'refused',
    ],
  ]) {
    const H = rig(t);
    const { End: Sender, Outcome } = await H.sender(H.file('big.bin', Buffer.alloc(48 << 20)));
    H.serve('first', Sender);
    H.start();
    await soon(() => fs.existsSync(path.join(H.Work, 'received')));
    End(H);
    const Over = await Outcome;
    assert.deepEqual([Over.Ok, Over.Code], [false, Code]);
    await soon(() => !fs.existsSync(path.join(H.Work, 'received')));
    assert.deepEqual(H.state.shown, []);
  }
});

test('files that are here are sent when the server fetches them', async (t) => {
  const H = rig(t);
  const Folder = path.join(H.Work, 'server');
  const Outcome = new Promise((OnEnd) =>
    H.serve(
      'first',
      new Engine.FileReceiver(
        {
          Disk: H.Work,
          Open: async () => (fs.mkdirSync(Folder), Folder),
          Keep: async () => {},
          Discard: async () => {},
        },
        { OnEnd }
      )
    )
  );
  H.start({ Direction: 'to-server', Sources: [H.file('log.txt')] });
  assert.equal((await Outcome).Ok, true);
  assert.equal(fs.readFileSync(path.join(Folder, 'log.txt'), 'utf8'), 'log.txt');
  assert.deepEqual(H.state.shown, []);
});

test('a server that knows of it is told what this client takes, and no other is', async () => {
  const Remote = { Availability: () => ({ Available: true, Control: true }) };
  const { socket, probes, broadcast, Manager } = await boot({ remoteDesktop: Remote });
  probes[0]({ RemoteDesktop: true });
  await settle();
  assert.equal(socket.emitted('FileTransferAvailability').length, 0);
  probes[0]({ RemoteDesktop: true, FileTransfer: true });
  await settle();
  assert.equal(socket.emitted('FileTransferAvailability').length, 1);
  broadcast.emit('FileManagementChanged');
  assert.equal(socket.emitted('FileTransferAvailability').length, 2, 'and when that changes');
  const Answers = [];
  socket.trigger('FileTransferStart', { TransferID: 7 }, (Answer) => Answers.push(Answer));
  assert.equal(Answers[0].Ok, false);
  socket.trigger('FileTransferCancel', 'unknown');
  Manager.Terminate?.();
});
