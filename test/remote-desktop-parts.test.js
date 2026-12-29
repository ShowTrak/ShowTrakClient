const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSelfSigned } = require('./helpers/self-signed');
const { fakeImage } = require('./helpers/remote-desktop-harness');

// Covers the small parts of Remote Desktop that only calculate or read:
// ./availability, ./wire, ./still, ./machine, ./service-record and the presets of
// the capture host.

const MODULES = path.join(__dirname, '..', 'dist', 'Modules');
const load = (...Parts) => require(path.join(MODULES, ...Parts));
const { DecideAvailability, DefaultMode, DescribeStatus, IsSupported, MissingFor } = load(
  'RemoteDesktop',
  'availability.js'
);
const { CreateLineReader, EncodeLine } = load('RemoteDesktop', 'wire.js');
const { CreateQueue, PickSource, TakeStill } = load('RemoteDesktop', 'still.js');
const { DisplayServer } = load('RemoteDesktop', 'machine.js');
const { DecideState, IsUsable, ReadRecord } = load('RemoteDesktop', 'service-record.js');
const { CodecFor, FitPicture, SettingsFor } = load('RemoteDesktop', 'host', 'presets.js');
const { FindDisplay, ScreenNumberAt } = load('DisplayMonitor', 'screen-number.js');

const LINUX = {
  Platform: 'linux',
  Display: 'x11',
  Permissions: null,
  Program: true,
  Service: null,
};
const MAC = {
  ...LINUX,
  Platform: 'darwin',
  Display: null,
  Permissions: { ScreenRecording: true, Accessibility: true },
};

// ---- What this machine offers -----------------------------------------------------

test('what is offered, and why not', () => {
  const say = (Mode, Encrypted, Facts) => {
    const Said = DecideAvailability(Mode, Encrypted, Facts);
    return [Said.Available, Said.Reason, Said.Control, Said.ControlReason];
  };
  assert.deepEqual(say('control', true, LINUX), [true, null, true, null]);
  assert.deepEqual(say('view', true, LINUX), [true, null, false, 'view-only']);
  assert.deepEqual(say('off', true, LINUX), [false, 'disabled', false, null]);
  assert.deepEqual(say('control', false, LINUX), [false, 'unencrypted', false, null]);
  assert.deepEqual(say('control', true, { ...LINUX, Program: false }), [
    true,
    null,
    false,
    'unsupported',
  ]);
  assert.deepEqual(say('control', true, MAC), [true, null, true, null]);
  assert.deepEqual(
    say('control', true, { ...MAC, Permissions: { ScreenRecording: true, Accessibility: false } }),
    [true, null, false, 'permission']
  );
  assert.deepEqual(say('control', true, { ...LINUX, Platform: 'freebsd' }), [
    false,
    'unsupported',
    false,
    null,
  ]);
  assert.equal(
    DecideAvailability('control', true, { ...LINUX, Service: 'update-needed' }).SecureDesktop,
    'update-needed'
  );
  // An older service that still does its work is only news at the machine.
  assert.equal(
    DecideAvailability('control', true, {
      ...LINUX,
      Service: 'update-needed',
      ServiceUsable: true,
    }).SecureDesktop,
    'available'
  );
});

test('the config window says what stands in the way, in the order it can be dealt with', () => {
  const NoScreen = { ...MAC, Permissions: { ScreenRecording: false, Accessibility: false } };
  const NoControl = { ...MAC, Permissions: { ScreenRecording: true, Accessibility: false } };
  assert.match(DescribeStatus('control', NoScreen), /^Not working: macOS/);
  assert.match(DescribeStatus('control', NoControl), /^View only for now: macOS/);
  assert.match(DescribeStatus('view', NoControl), /but not control it/);
  assert.match(DescribeStatus('off', NoScreen), /cannot see or control/);
  for (const Mode of ['control', 'off']) {
    assert.match(DescribeStatus(Mode, { ...LINUX, Display: 'wayland' }), /Wayland.*X11/);
  }
});

test('it starts switched off where somebody has to approve something first', () => {
  assert.deepEqual(['darwin', 'win32', 'linux', 'freebsd'].map(DefaultMode), [
    'off',
    'off',
    'control',
    'off',
  ]);
});

test('what is missing for a choice, in the order it is asked for', () => {
  const mac = (ScreenRecording, Accessibility) => ({
    ...MAC,
    Permissions: { ScreenRecording, Accessibility },
  });
  assert.deepEqual(MissingFor('control', mac(false, false)), ['screen-recording', 'accessibility']);
  assert.deepEqual(MissingFor('view', mac(false, false)), ['screen-recording']);
  assert.deepEqual(MissingFor('control', mac(true, false)), ['accessibility']);
  assert.deepEqual(MissingFor('control', mac(true, true)), []);
  assert.deepEqual(MissingFor('off', mac(false, false)), []);
  const Windows = { ...LINUX, Platform: 'win32', Display: null };
  assert.deepEqual(MissingFor('view', { ...Windows, Service: 'not-installed' }), ['service']);
  assert.deepEqual(MissingFor('control', { ...Windows, Service: 'update-needed' }), ['service']);
  assert.deepEqual(MissingFor('control', { ...Windows, Service: 'available' }), []);
  assert.deepEqual(MissingFor('control', LINUX), []);
  const Wayland = { ...LINUX, Display: 'wayland' };
  assert.deepEqual([IsSupported(Wayland), MissingFor('control', Wayland)], [false, []]);
  assert.equal(IsSupported(mac(false, false)), true);
});

test('a Wayland desktop is known by what it sets, also where it offers X11 as well', () => {
  assert.equal(DisplayServer({ DISPLAY: ':0' }), 'x11');
  assert.equal(DisplayServer({ DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' }), 'x11');
  assert.equal(DisplayServer({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }), 'wayland');
  assert.equal(DisplayServer({ DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' }), 'wayland');
  assert.equal(DisplayServer({}), 'none');
});

test('a monitor is found by its own id first, and never by a number that moved on', () => {
  const Displays = [{ id: 5 }, { id: 6 }];
  assert.equal(ScreenNumberAt(0), 1);
  assert.equal(FindDisplay(Displays, { ScreenNumber: 2 }), Displays[1]);
  assert.equal(FindDisplay(Displays, { ScreenNumber: 1, SessionID: '6' }), Displays[1]);
  assert.equal(FindDisplay(Displays, { ScreenNumber: 1, SessionID: '9' }), null);
  for (const Bad of [null, undefined, {}, { ScreenNumber: 0 }, { ScreenNumber: 3 }]) {
    assert.equal(FindDisplay(Displays, Bad), null);
  }
});

// ---- Lines ----------------------------------------------------------------------

test('messages survive being cut anywhere, and what is not one is passed over', () => {
  const Read = [];
  const Reader = CreateLineReader((Message) => Read.push(Message));
  const Bytes = Buffer.from(
    'Chromium says hello\n{"no":"kind"}\n{broken\n' +
      EncodeLine({ t: 'input', events: [{ t: 'x', s: 'Zoë\n£' }] }) +
      EncodeLine({ t: 'release' })
  );
  for (const Byte of Bytes) Reader(Buffer.from([Byte]));
  assert.deepEqual(Read, [{ t: 'input', events: [{ t: 'x', s: 'Zoë\n£' }] }, { t: 'release' }]);
});

// ---- The presets --------------------------------------------------------------------

test('a picture keeps the shape of its monitor, is never enlarged and has even sides', () => {
  const fit = (Width, Height, Preset) => {
    const Size = FitPicture({ Width, Height }, Preset);
    return [Size.Width, Size.Height];
  };
  assert.deepEqual(fit(3840, 2160, 'sharp'), [2560, 1440]);
  assert.deepEqual(fit(3840, 2160, 'balanced'), [1920, 1080]);
  assert.deepEqual(fit(1920, 1080, 'sharp'), [1920, 1080]);
  assert.deepEqual(fit(1080, 1920, 'low'), [720, 1280], 'on its side');
  assert.deepEqual(fit(1366, 768, 'low'), [1280, 718]);
  assert.deepEqual(fit(1365, 767, 'balanced'), [1364, 766]);
  assert.deepEqual(fit(5120, 1440, 'minimal'), [960, 270]);
});

test('the H.264 level holds the picture and the rate', () => {
  assert.equal(CodecFor({ Width: 1920, Height: 1080 }, 30), 'avc1.640028');
  assert.equal(CodecFor({ Width: 2560, Height: 1440 }, 30), 'avc1.640032');
  assert.equal(CodecFor({ Width: 1280, Height: 720 }, 10), 'avc1.64001f');
  assert.deepEqual(SettingsFor({ Width: 1920, Height: 1080 }, 'balanced'), {
    Width: 1920,
    Height: 1080,
    Codec: 'avc1.640028',
    Fps: 20,
    Bitrate: 3_000_000,
    MaxUnacknowledged: 8,
  });
  assert.equal(SettingsFor({ Width: 1920, Height: 1080 }, 'minimal').MaxUnacknowledged, 3);
});

// ---- Stills ---------------------------------------------------------------------------

test('the JPEG is only made for a picture the server does not have', async () => {
  let Compressed = 0;
  const Image = fakeImage('p');
  const Sources = async () => [
    { display_id: '1', thumbnail: { ...Image, toJPEG: () => Buffer.from([(Compressed += 1)]) } },
  ];
  const First = await TakeStill({ MaxWidth: 480 }, '1', Sources);
  await TakeStill({ MaxWidth: 480, Since: First.Hash }, '1', Sources);
  assert.equal(Compressed, 1);
  const Better = await TakeStill({ MaxWidth: 480, Quality: 90, Since: First.Hash }, '1', Sources);
  assert.notEqual(Better.Image, null, 'another quality is another picture');
});

test('the size asked for is held down: every monitor is captured at it', async () => {
  const Asked = [];
  const Sources = async (Options) => {
    Asked.push(Options.thumbnailSize);
    return [];
  };
  assert.equal((await TakeStill({ MaxWidth: 1e9, MaxHeight: -4 }, '1', Sources)).Ok, false);
  await TakeStill({ MaxWidth: 'wide' }, '1', Sources);
  assert.deepEqual(Asked, [
    { width: 1920, height: 32 },
    { width: 480, height: 270 },
  ]);
});

test('a picture is never of another monitor than the one asked for', () => {
  const source = (display_id) => ({ display_id, thumbnail: null });
  assert.equal(PickSource([source('1'), source('2')], '2').display_id, '2');
  assert.equal(PickSource([source('1'), source('2')], '3'), null);
  assert.equal(PickSource([source('1')], '3'), null);
  assert.ok(PickSource([source('')], '3'), 'one monitor, which the system did not name');
  assert.equal(PickSource([source(''), source('')], '3'), null);
});

test('a server that asks faster than this machine answers is told so', async () => {
  const Queue = CreateQueue(2);
  let finish;
  const First = Queue(() => new Promise((Resolve) => (finish = Resolve)));
  const Second = Queue(async () => 'second');
  await assert.rejects(
    Queue(async () => 'third'),
    /Busy/
  );
  finish('first');
  assert.deepEqual(await Promise.all([First, Second]), ['first', 'second']);
  await assert.rejects(Queue(() => Promise.reject(new Error('x'))));
  assert.equal(await Queue(async () => 'on it goes'), 'on it goes');
});

// ---- The Windows desktop service ---------------------------------------------------------

test('the service is used while it speaks the same words to the same server', () => {
  const Pinned = createSelfSigned().Certificate;
  const Other = createSelfSigned().Certificate;
  const Bundled = '1.2.0';
  const installed = (Overrides) => ({
    version: '1.2.0',
    certificate: Pinned,
    ...Overrides,
  });
  const both = (Record, Certificate = Pinned) => [
    DecideState(Record, Bundled, Certificate),
    IsUsable(Record, Bundled, Certificate),
  ];
  assert.deepEqual(both(null), ['not-installed', false]);
  assert.deepEqual(both(installed()), ['available', true]);
  assert.deepEqual(both(installed({ version: '1.1.0' })), ['update-needed', true]);
  assert.deepEqual(both(installed({ version: '2.0.0' })), ['update-needed', false]);
  assert.deepEqual(both(installed({ certificate: Other })), ['update-needed', false]);
  assert.deepEqual(both(installed(), null), ['update-needed', false]);
});

test('a note of the service that cannot be read is as good as none', (t) => {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-service-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const write = (Name, Text) => fs.writeFileSync(path.join(Dir, Name), Text);
  assert.equal(ReadRecord(path.join(Dir, 'none')), null);
  write('certificate.pem', 'pem');
  for (const Text of ['', '{', '{"user":"S-1-5-21-1"}']) {
    write('install.json', Text);
    assert.equal(ReadRecord(Dir), null, Text);
  }
  write('install.json', '{"version":"1.0.0","user":"S-1-5-21-1","policyBefore":null}');
  assert.deepEqual(ReadRecord(Dir), { version: '1.0.0', certificate: 'pem' });
  fs.rmSync(path.join(Dir, 'certificate.pem'));
  assert.equal(ReadRecord(Dir), null);
});

test('a service that was installed for another account of this machine is as good as none', (t) => {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-service-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(Dir, 'certificate.pem'), 'pem');
  fs.writeFileSync(
    path.join(Dir, 'install.json'),
    JSON.stringify({ version: '1.0.0', account: 'SHOW-PC\\Operator' })
  );
  const found = (Env) => ReadRecord(Dir, Env) !== null;
  assert.equal(found({ USERDOMAIN: 'SHOW-PC', USERNAME: 'operator' }), true);
  assert.equal(found({ USERDOMAIN: 'SHOW-PC', USERNAME: 'guest' }), false);
  assert.equal(found({ USERDOMAIN: 'OTHER', USERNAME: 'operator' }), false);
  // Without a name of its own to go by, the service has the last word.
  assert.equal(found({}), true);
});
