const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadRemoteDesktop, request, ENDPOINT, TOKEN } = require('./helpers/remote-desktop-harness');

// Covers src/Modules/RemoteDesktop/index.ts: the preference, the one session it
// runs, and why a session or a still is refused. The process that makes the
// pictures is a recording stand-in; test/remote-desktop-source.test.js starts
// real ones.

test('control is allowed until chosen otherwise, and the choice is kept', (t) => {
  const { Manager, File, Broadcasts } = loadRemoteDesktop(t);
  assert.equal(Manager.GetMode(), 'control');
  for (const Mode of ['view', 'off', 'control']) {
    assert.equal(Manager.SetMode(Mode).Mode, Mode);
    assert.equal(Manager.GetMode(), Mode);
    assert.deepEqual(JSON.parse(fs.readFileSync(File, 'utf8')), { Mode });
    assert.deepEqual(Broadcasts.pop(), ['RemoteDesktopChanged'], 'the server is told');
  }
  assert.throws(() => Manager.SetMode('everything'), /control, view or off/);
  fs.writeFileSync(File, '{"Mode":"everything"}');
  assert.equal(Manager.GetMode(), 'control');
  Manager.SetMode('off');
  Manager.ResetPreference();
  assert.equal(fs.existsSync(File), false);
  assert.equal(Manager.GetMode(), 'control');
});

test('what makes the pictures is told everything it needs, and the log is not told the token', (t) => {
  const { Manager, Sources, Sink, Broadcasts, Logged } = loadRemoteDesktop(t);
  assert.deepEqual(Manager.Open(request(), ENDPOINT, Sink), { Ok: true });
  assert.deepEqual(Sources[0].Start, {
    t: 'start',
    url: 'wss://10.0.0.9:3000/remote-desktop/stream',
    token: TOKEN,
    certificate: 'pinned',
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    preset: 'balanced',
    allowControl: true,
    // On Windows the native program goes by the bounds alone.
    ...(process.platform === 'win32' ? {} : { display: '11' }),
  });
  assert.equal(Manager.ActiveCount(), 1);
  assert.deepEqual(Broadcasts.at(-1), ['RemoteDesktopSessionsChanged', 1]);
  assert.ok(Logged.length > 0);
  assert.ok(!Logged.join('\n').includes(TOKEN));
});

test('an IPv6 server and an unknown preset are both understood', (t) => {
  const { Manager, Sources, Sink } = loadRemoteDesktop(t);
  Manager.Open(request({ Preset: 'ultra' }), { ...ENDPOINT, Address: 'fd00::9' }, Sink);
  assert.equal(Sources[0].Start.url, 'wss://[fd00::9]:3000/remote-desktop/stream');
  assert.equal(Sources[0].Start.preset, 'balanced');
});

const REFUSED = [
  ['switched off', { mode: 'off' }, /is off on this client/],
  ['on an unencrypted connection', { plain: true }, /encrypted connection/],
  ['on a Wayland desktop', { machine: { Display: 'wayland' } }, /Wayland/],
  ['with no display at all', { machine: { Display: 'none' } }, /not available/],
  [
    'without the macOS permission',
    {
      machine: {
        Platform: 'darwin',
        Display: null,
        Permissions: { ScreenRecording: false, Accessibility: true },
      },
    },
    /has not been allowed/,
  ],
  [
    'on Windows without the native program',
    { machine: { Platform: 'win32', Display: null, Program: false } },
    /not available/,
  ],
  ['for a monitor that is not there', { display: { ScreenNumber: 9 } }, /not connected/],
  [
    'for a monitor whose number now belongs to another',
    { display: { ScreenNumber: 1, SessionID: '99' } },
    /not connected/,
  ],
];

for (const [When, { mode, plain, machine, display }, Why] of REFUSED) {
  test(`a session and a still are both refused ${When}, and nothing is started`, async (t) => {
    const { Manager, Sources, Captures, Sink, Exits } = loadRemoteDesktop(t, { machine });
    if (mode) Manager.SetMode(mode);
    const Asked = request(display ? { Display: display } : {});
    const Session = Manager.Open(Asked, { ...ENDPOINT, ...(plain && { Certificate: null }) }, Sink);
    const Still = await Manager.Still({ Display: Asked.Display }, !plain);
    for (const Result of [Session, Still]) {
      assert.equal(Result.Ok, false);
      assert.match(Result.Error, Why);
    }
    assert.deepEqual(Sources, []);
    assert.deepEqual(Captures, [], 'on macOS this alone would put a question on the screen');
    assert.deepEqual(Exits, []);
    assert.equal(Manager.ActiveCount(), 0);
  });
}

test('a request that is not one is refused, not acted on', async (t) => {
  const { Manager, Sources, Sink } = loadRemoteDesktop(t);
  for (const Bad of [
    null,
    'open',
    {},
    request({ SessionID: '../x' }),
    request({ Token: 'short' }),
    request({ Token: 7 }),
    request({ Display: null }),
  ]) {
    assert.equal(Manager.Open(Bad, ENDPOINT, Sink).Ok, false, JSON.stringify(Bad));
  }
  assert.deepEqual(Sources, []);
  assert.equal((await Manager.Still(null, true)).Ok, false);
});

test('view only: stills and sessions as before, without control', async (t) => {
  const { Manager, Sources, Sink } = loadRemoteDesktop(t);
  Manager.SetMode('view');
  assert.deepEqual(Manager.Availability(true), {
    Available: true,
    Reason: null,
    Control: false,
    ControlReason: 'view-only',
    SecureDesktop: null,
  });
  assert.equal(Manager.Open(request(), ENDPOINT, Sink).Ok, true);
  assert.equal(Sources[0].Start.allowControl, false);
  assert.equal((await Manager.Still({ Display: { ScreenNumber: 1 } }, true)).Ok, true);
});

test('the preference applies to the session that is open', (t) => {
  const { Manager, Sources, Sink, Exits } = loadRemoteDesktop(t);
  Manager.Open(request(), ENDPOINT, Sink);
  Manager.SetMode('view');
  Manager.SetMode('control');
  assert.deepEqual(Sources[0].said, [
    ['allow-control', false],
    ['allow-control', true],
  ]);
  Manager.SetMode('off');
  assert.deepEqual(Sources[0].said.at(-1), ['stop', 'disabled']);
  assert.deepEqual(Exits, [['r1', { Reason: 'disabled', Error: null }]]);
  assert.equal(Manager.ActiveCount(), 0);
});

test('one session at a time, and each is said to have ended exactly once', (t) => {
  const { Manager, Sources, Sink, Exits, watchers } = loadRemoteDesktop(t);
  Manager.Open(request(), ENDPOINT, Sink);
  Manager.Open(request({ SessionID: 'r2' }), ENDPOINT, Sink);
  assert.deepEqual(Sources[0].said, [['stop', 'replaced']]);
  Sources[0].end({ Reason: 'replaced' });
  assert.deepEqual(Exits, [['r1', { Reason: 'replaced', Error: null }]]);
  Manager.Close('r1');
  assert.equal(Manager.ActiveCount(), 1, 'the name of the earlier one ends nothing');
  Manager.Close('r2');
  Manager.CloseAll('client-disconnected');
  Sources[1].end({ Reason: 'closed' });
  assert.deepEqual(Exits.slice(1), [['r2', { Reason: 'closed', Error: null }]]);
  assert.equal(watchers(), 0, 'nothing goes on watching the monitors');
});

test('one that ends by itself says why', (t) => {
  const { Manager, Sources, Sink, Exits, Broadcasts } = loadRemoteDesktop(t);
  Manager.Open(request(), ENDPOINT, Sink);
  Sources[0].end({ Reason: 'failed', Error: 'the server refused it' });
  assert.deepEqual(Exits, [['r1', { Reason: 'failed', Error: 'the server refused it' }]]);
  assert.deepEqual(Broadcasts.at(-1), ['RemoteDesktopSessionsChanged', 0]);
});

function on(t, Platform) {
  const Real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: Platform, configurable: true });
  t.after(() => Object.defineProperty(process, 'platform', Real));
}
const onWindows = (t) => on(t, 'win32');

test('a session ends when its monitor moves, changes or goes, and not when another does', (t) => {
  on(t, 'linux');
  const { Manager, World, Sources, Sink, Exits, displaysChanged } = loadRemoteDesktop(t);
  Manager.Open(request(), ENDPOINT, Sink);
  World.Displays.pop();
  displaysChanged();
  assert.equal(Manager.ActiveCount(), 1, 'the other monitor');
  for (const Change of [
    (Shown) => (Shown.bounds.x = 100),
    (Shown) => (Shown.bounds.width = 1280),
    (Shown) => (Shown.scaleFactor = 2),
    (Shown) => (Shown.rotation = 90),
    () => (World.Displays = []),
  ]) {
    if (!Manager.ActiveCount()) Manager.Open(request(), ENDPOINT, Sink);
    Exits.length = 0;
    Change(World.Displays[0]);
    displaysChanged();
    assert.deepEqual(Exits, [['r1', { Reason: 'display-changed', Error: null }]], String(Change));
    assert.deepEqual(Sources.at(-1).said, [['stop', 'display-changed']]);
  }
});

test('on Windows only a monitor that is gone ends it: the program follows the rest', (t) => {
  onWindows(t);
  const { Manager, World, Sink, Exits, displaysChanged } = loadRemoteDesktop(t);
  Manager.SetMode('control');
  Manager.Open(request(), ENDPOINT, Sink);
  Object.assign(World.Displays[0].bounds, { x: 100, width: 1280 });
  World.Displays[0].scaleFactor = 1.5;
  displaysChanged();
  assert.deepEqual(Exits, []);
  World.Displays = [];
  displaysChanged();
  assert.deepEqual(Exits, [['r1', { Reason: 'display-changed', Error: null }]]);
});

test('losing the monitor is not called a failure, whoever notices first', (t) => {
  const { Manager, World, Sources, Sink, Exits } = loadRemoteDesktop(t);
  Manager.Open(request(), ENDPOINT, Sink);
  World.Displays = [];
  Sources[0].end({ Reason: 'failed', Error: 'the capture ended' });
  assert.deepEqual(Exits, [['r1', { Reason: 'display-changed', Error: null }]]);
});

test('a source that cannot be started is a refusal', (t) => {
  const { Manager, Sink, Exits } = loadRemoteDesktop(t, {
    startSource: () => {
      throw new Error('no such program');
    },
  });
  assert.deepEqual(Manager.Open(request(), ENDPOINT, Sink), {
    Ok: false,
    Error: 'no such program',
  });
  assert.equal(Manager.ActiveCount(), 0);
  assert.deepEqual(Exits, []);
});

// ---- The guided setup -------------------------------------------------------------

const mac = (ScreenRecording, Accessibility) => ({
  Platform: 'darwin',
  Display: null,
  MacVersion: '27.3',
  Permissions: { ScreenRecording, Accessibility },
});
const SETUP = { Mode: 'control', Steps: ['screen-recording', 'accessibility'] };

/** The manager on a Mac, and what its setup asked of macOS. */
function onMac(t, Machine = mac(false, false)) {
  const Asked = [];
  const Loaded = loadRemoteDesktop(t, {
    machine: Machine,
    mocks: {
      './setup': {
        OpenPermission: async (Permission) => Asked.push(Permission),
        TestPicture: async (Display) => Asked.push(`picture of ${Display}`),
        Restart: () => Asked.push('restart'),
      },
    },
  });
  const Note = path.join(path.dirname(Loaded.File), 'RemoteDesktopSetup.json');
  return {
    ...Loaded,
    Asked,
    Note,
    change: (By) => {
      fs.writeFileSync(
        Note,
        JSON.stringify({ ...JSON.parse(fs.readFileSync(Note, 'utf8')), ...By })
      );
    },
  };
}

test('it cannot be turned on before macOS allows it', (t) => {
  const { Manager, World, File } = onMac(t);
  assert.throws(() => Manager.SetMode('control'), /permission/);
  assert.throws(() => Manager.SetMode('view'), /permission/);
  assert.equal(fs.existsSync(File), false);
  World.Machine = { ...World.Machine, ...mac(true, false) };
  assert.equal(Manager.SetMode('view').Mode, 'view');
  assert.throws(() => Manager.SetMode('control'), /permission/);
  assert.equal(Manager.GetMode(), 'view');
  assert.deepEqual(Manager.Status().Missing, { control: ['accessibility'], view: [] });
});

test('nor on a Wayland desktop, while a missing Windows service is no obstacle', (t) => {
  const Wayland = loadRemoteDesktop(t, { machine: { Display: 'wayland' } });
  assert.throws(() => Wayland.Manager.SetMode('control'), /Wayland/);
  assert.equal(Wayland.Manager.Status().Supported, false);
  const Windows = loadRemoteDesktop(t, {
    machine: { Platform: 'win32', Display: null, Service: 'not-installed' },
  });
  assert.equal(Windows.Manager.SetMode('control').Mode, 'control');
});

test('a setup is gone on with after a restart, once', async (t) => {
  const { Manager, Asked, Note } = onMac(t);
  assert.equal(Manager.ResumeSetup(), false, 'no setup, no window');
  await Manager.OpenPermission('screen-recording', SETUP);
  assert.deepEqual(Asked, ['screen-recording']);
  assert.equal(Manager.ResumeSetup(), true);
  assert.deepEqual(Manager.Status().Resume, SETUP);
  assert.equal(fs.existsSync(Note), false);
  Manager.EndSetup();
  assert.equal(Manager.Status().Resume, null);
  assert.equal(Manager.ResumeSetup(), false);
  Manager.RestartForSetup(SETUP);
  assert.equal(Asked.at(-1), 'restart');
  assert.equal(Manager.ResumeSetup(), true);
});

test('a note that is old, from before a reboot, ended or damaged opens nothing', async (t) => {
  const { Manager, Note, change } = onMac(t);
  const resumed = async (Spoil) => {
    await Manager.OpenPermission('accessibility', SETUP);
    Spoil();
    return Manager.ResumeSetup();
  };
  assert.equal(await resumed(() => {}), true);
  assert.equal(await resumed(() => change({ At: Date.now() - 11 * 60_000 })), false);
  assert.equal(await resumed(() => change({ At: Date.now() + 60_000 })), false, 'the clock moved');
  assert.equal(await resumed(() => change({ Mode: 'off' })), false);
  assert.equal(await resumed(() => fs.writeFileSync(Note, '{')), false);
  assert.equal(await resumed(() => Manager.EndSetup()), false);
  assert.equal(await resumed(() => Manager.ResetPreference()), false);
  t.mock.method(os, 'uptime', () => 30);
  assert.equal(await resumed(() => change({ At: Date.now() - 60_000 })), false, 'a reboot since');
  assert.equal(fs.existsSync(Note), false);
});

test('the test picture is only taken where macOS would not ask for permission', async (t) => {
  const { Manager, World, Asked } = onMac(t);
  await assert.rejects(Manager.TestPicture(), /has not been allowed/);
  World.Machine = { ...World.Machine, ...mac(true, false) };
  await Manager.TestPicture();
  assert.deepEqual(Asked, ['picture of 11']);
  const Linux = loadRemoteDesktop(t);
  await assert.rejects(Linux.Manager.TestPicture(), /Only macOS/);
  await assert.rejects(Linux.Manager.OpenPermission('accessibility', SETUP), /Only macOS/);
});

test('the server is told of a change once, and of a refusal it did not expect', (t) => {
  const { Manager, World, Sink, Broadcasts } = loadRemoteDesktop(t, {
    machine: {
      Platform: 'darwin',
      Display: null,
      Permissions: { ScreenRecording: true, Accessibility: false },
    },
  });
  assert.equal(Manager.Availability(true).ControlReason, 'permission');
  Manager.Refresh();
  Broadcasts.length = 0;
  Manager.Refresh();
  assert.deepEqual(Broadcasts, [], 'nothing changed');
  World.Machine.Permissions = { ScreenRecording: false, Accessibility: false };
  Manager.Open(request(), ENDPOINT, Sink);
  assert.deepEqual(Broadcasts, [['RemoteDesktopChanged']]);
});

// ---- Stills ---------------------------------------------------------------------

test('a still is the monitor asked for, and is not sent again while nothing changed', async (t) => {
  const { Manager, Captures } = loadRemoteDesktop(t);
  const Asked = { Display: { ScreenNumber: 2 }, MaxWidth: 480, MaxHeight: 270, Quality: 60 };
  const First = await Manager.Still(Asked, true);
  assert.equal(String(First.Image), 'jpeg 60 pixels of 22');
  assert.deepEqual([First.Width, First.Height], [480, 270]);
  assert.deepEqual(Captures, [{ types: ['screen'], thumbnailSize: { width: 480, height: 270 } }]);
  const Second = await Manager.Still({ ...Asked, Since: First.Hash }, true);
  assert.deepEqual([Second.Ok, Second.Hash, Second.Image], [true, First.Hash, null]);
});

test('stills are taken one at a time, and one switched off while waiting is not taken', async (t) => {
  const { Manager, World, Captures } = loadRemoteDesktop(t);
  const Asked = { Display: { ScreenNumber: 1 } };
  let captured;
  World.Capturing = new Promise((Resolve) => (captured = Resolve));
  const Both = [Manager.Still(Asked, true), Manager.Still(Asked, true)];
  await new Promise(setImmediate);
  Manager.SetMode('off');
  captured();
  const [First, Second] = await Promise.all(Both);
  assert.equal(First.Ok, true, 'this one was already being taken');
  assert.match(Second.Error, /is off on this client/);
  assert.equal(Captures.length, 1);
});

test('the native program takes the still where it can, and Electron captures nothing then', async (t) => {
  const { Manager, World, Captures, Programs, Sink } = loadRemoteDesktop(t);
  const Taken = { Hash: 'n1', Image: Buffer.from('jpeg'), Width: 832, Height: 468 };
  World.Program = () => Taken;
  const Asked = { Display: { ScreenNumber: 2 }, MaxWidth: 832, MaxHeight: 9999, Since: 'n0' };
  assert.deepEqual(await Manager.Still(Asked, true), { Ok: true, ...Taken });
  assert.deepEqual(Programs[0].asked, [
    { Bounds: World.Displays[1].bounds, Width: 832, Height: 1920, Quality: 60, Since: 'n0' },
  ]);
  assert.deepEqual(Captures, []);
  // A session that makes way for another is no reason to stop, the connection is.
  Manager.Open(request(), ENDPOINT, Sink);
  assert.equal(Programs[0].ended, 0);
  Manager.CloseAll('client-disconnected');
  assert.equal(Programs[0].ended, 1);
  assert.equal(Programs.length, 1);
});

test('switched off while the program is taking one, Electron does not take it instead', async (t) => {
  const { Manager, World, Captures, Programs } = loadRemoteDesktop(t);
  World.Program = () => {
    Manager.SetMode('off');
    return null;
  };
  assert.match(
    (await Manager.Still({ Display: { ScreenNumber: 1 } }, true)).Error,
    /is off on this/
  );
  assert.equal(Programs[0].ended, 1);
  assert.deepEqual(Captures, []);
});

test('without the permission macOS is not asked for a still in any way', async (t) => {
  const { Manager, World, Captures, Programs } = loadRemoteDesktop(t, {
    machine: {
      Platform: 'darwin',
      Display: null,
      Permissions: { ScreenRecording: true, Accessibility: true },
    },
  });
  World.Program = () => ({ Hash: 'n1', Image: null, Width: 832, Height: 468 });
  Manager.SetMode('view');
  const Asked = { Display: { ScreenNumber: 1 } };
  assert.equal((await Manager.Still(Asked, true)).Hash, 'n1');
  World.Machine.Permissions = { ScreenRecording: false, Accessibility: true };
  assert.equal((await Manager.Still(Asked, true)).Ok, false);
  assert.equal(Programs[0].asked.length, 1);
  assert.deepEqual(Captures, []);
});

// ---- The Windows desktop service --------------------------------------------------

const windows = { Platform: 'win32', Display: null, Service: 'available' };

test('the desktop service is asked for when it can be used', (t) => {
  onWindows(t);
  for (const [Usable, Args] of [
    [true, ['session', '--service']],
    [false, ['session']],
  ]) {
    const { Manager, Sources, Sink } = loadRemoteDesktop(t, {
      machine: windows,
      mocks: { './service-record': { ServiceIsUsable: () => Usable } },
    });
    Manager.SetMode('control');
    Manager.Open(request(), ENDPOINT, Sink);
    assert.deepEqual(Sources[0].Command.Args, Args);
    assert.equal(Sources[0].Start.display, undefined, 'the native program goes by the bounds');
  }
});

test('installing the service is shown as it happens, one at a time', async (t) => {
  onWindows(t);
  let finish;
  const { Manager } = loadRemoteDesktop(t, {
    machine: { ...windows, Service: 'update-needed' },
    mocks: {
      './service': {
        InstallService: (Certificate) => {
          assert.equal(Certificate, 'pinned');
          return new Promise((Resolve, Reject) => (finish = Reject));
        },
      },
    },
  });
  assert.deepEqual(Manager.Status().Service, { State: 'update-needed', Busy: false });
  const Installing = Manager.InstallService();
  assert.equal(Manager.Status().Service.Busy, true);
  await assert.rejects(Manager.RemoveService(), /already waiting/);
  finish(new Error('Approval was not given.'));
  await assert.rejects(Installing, /Approval was not given/);
  assert.equal(Manager.Status().Service.Busy, false);
});

test('there is no desktop service to install anywhere but on Windows', async (t) => {
  if (process.platform === 'win32') return;
  const { Manager } = loadRemoteDesktop(t);
  await assert.rejects(Manager.InstallService(), /Windows only/);
  await assert.rejects(Manager.RemoveService(), /Windows only/);
  await Manager.RemoveServiceForUninstall(1000);
  assert.equal(Manager.Status().Service, null);
});
