const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Exercises the per-platform resolvers in src/Modules/DisplayMonitor/identity.ts.
//
// display-identity.test.js already covers the EDID parser and the pure matcher.
// What was untested is everything that talks to the OS - the three resolvers
// that actually produce the identities the matcher consumes.
//
// Why it matters: Electron's `display.id` is a runtime handle that changes on
// reboot. These resolvers are what give a monitor a durable identity, which is
// what "critical display missing" alerts are keyed on. A resolver that returns
// a fingerprint of the wrong stability - one that changes on reboot, or one
// that is identical across two monitors of the same model - turns that alert
// into either a false alarm every restart or a missed one when a screen dies.
//
// Every resolver is also FAIL-SOFT by design: missing tools, denied permissions
// and unusual hardware must all produce an empty list rather than an exception,
// because the caller falls back to a session-scoped id and the client has to
// keep running either way.
//
// Fixture provenance: the macOS JSON shape (key names, the `"4112 x 2658"`
// spacing, the `spdisplays_yes` sentinel) was captured from a real
// `system_profiler SPDisplaysDataType -json` run; the identifying values are
// synthetic.

// This file: the macOS and Linux resolvers, how each platform is routed to its
// own, and the physical size helpers. The Windows resolver has
// display-identity-resolvers-windows.test.js; the scripted OS underneath them
// all is test/helpers/display-identity-scripted-os.js.

const { load } = require('./helpers/display-identity-scripted-os');

// ===========================================================================
// macOS
// ===========================================================================

/** A display entry in the shape system_profiler really emits. */
function macDisplay(Overrides = {}) {
  return {
    _name: 'Studio Display',
    '_spdisplays_display-product-id': 'a050',
    '_spdisplays_display-serial-number': '0x1a2b3c4d',
    '_spdisplays_display-vendor-id': '610',
    _spdisplays_pixels: '5120 x 2880',
    _spdisplays_resolution: '2560 x 1440 @ 60.00Hz',
    spdisplays_main: 'spdisplays_yes',
    spdisplays_online: 'spdisplays_yes',
    ...Overrides,
  };
}

const macJson = (displays) =>
  JSON.stringify({ SPDisplaysDataType: [{ _name: 'Apple M4', spdisplays_ndrvs: displays }] });

function loadMac(displays, Options = {}) {
  return load({
    platform: 'darwin',
    command: (cmd) => (cmd === 'system_profiler' ? macJson(displays) : null),
    ...Options,
  });
}

test('macOS reads identities from system_profiler', async () => {
  const { Mod, commands } = loadMac([macDisplay()]);

  const [Identity] = await Mod.GetDisplayIdentities();

  assert.deepEqual(commands[0].args, ['SPDisplaysDataType', '-json']);
  assert.equal(Identity.Manufacturer, '610');
  assert.equal(Identity.Product, 'a050');
  assert.equal(Identity.Serial, '0x1a2b3c4d');
  assert.equal(Identity.Name, 'Studio Display');
  assert.equal(Identity.Primary, true);
  assert.equal(Identity.Fingerprint, 'mac:610:a050:0x1a2b3c4d');
});

test('macOS prefers the NATIVE pixel count over the logical resolution', async () => {
  // The matcher compares against Electron's size × scaleFactor, i.e. physical
  // pixels. On any Retina panel the logical figure is half that, so reading the
  // wrong field means the resolution pass never matches and every display falls
  // through to positional order.
  const { Mod } = loadMac([macDisplay()]);
  const [Identity] = await Mod.GetDisplayIdentities();

  assert.equal(Identity.Width, 5120);
  assert.equal(Identity.Height, 2880);
});

test('macOS falls back to the logical resolution when no pixel count is given', async () => {
  const Display = macDisplay();
  delete Display._spdisplays_pixels;

  const { Mod } = loadMac([Display]);
  const [Identity] = await Mod.GetDisplayIdentities();

  assert.equal(Identity.Width, 2560);
  assert.equal(Identity.Height, 1440);
});

test('macOS accepts the alternative key spellings system_profiler uses', async () => {
  // The underscore-prefixed and bare forms both appear across macOS versions.
  const { Mod } = loadMac([
    {
      _name: 'DELL U2720Q',
      'spdisplays_display-product-id': 'b1c2',
      'spdisplays_display-serial-number': 'SN-2',
      'spdisplays_display-vendor-id': '10ac',
      spdisplays_resolution: '3840 x 2160',
    },
  ]);

  const [Identity] = await Mod.GetDisplayIdentities();
  assert.equal(Identity.Manufacturer, '10ac');
  assert.equal(Identity.Product, 'b1c2');
  assert.equal(Identity.Serial, 'SN-2');
  assert.equal(Identity.Width, 3840);
});

test('macOS marks exactly the display the OS calls main as primary', async () => {
  // The primary flag is the matcher's highest-confidence pass, so a second
  // display wrongly flagged would steal the built-in panel's identity.
  const { Mod } = loadMac([
    macDisplay({ _name: 'Built-in', spdisplays_main: 'spdisplays_yes' }),
    macDisplay({ _name: 'External', spdisplays_main: 'spdisplays_no' }),
    macDisplay({ _name: 'Projector', spdisplays_main: undefined }),
  ]);

  const Identities = await Mod.GetDisplayIdentities();
  assert.deepEqual(
    Identities.map((I) => I.Primary),
    [true, false, false]
  );
});

test('a macOS panel with no identifying data at all gets no fingerprint', async () => {
  // Fail-soft, not fail-wrong: a null fingerprint tells the caller to use a
  // session-scoped id. Inventing one from the name would produce an identity
  // shared by every monitor of that model in the rack.
  const { Mod } = loadMac([{ _name: 'Generic Display', _spdisplays_pixels: '1920 x 1080' }]);

  const [Identity] = await Mod.GetDisplayIdentities();
  assert.equal(Identity.Fingerprint, null);
  assert.equal(Identity.Name, 'Generic Display');
  assert.equal(Identity.Width, 1920);
});

test('a serial alone is enough to fingerprint a macOS panel', async () => {
  const { Mod } = loadMac([{ _name: 'Panel', '_spdisplays_display-serial-number': 'SN-9' }]);
  const [Identity] = await Mod.GetDisplayIdentities();
  assert.equal(Identity.Fingerprint, 'mac:::SN-9');
});

test('a vendor without a product is not enough', async () => {
  const { Mod } = loadMac([{ _name: 'Panel', '_spdisplays_display-vendor-id': '610' }]);
  assert.equal((await Mod.GetDisplayIdentities())[0].Fingerprint, null);
});

test('macOS walks every GPU, so displays on a second card are not lost', async () => {
  const { Mod } = load({
    platform: 'darwin',
    command: () =>
      JSON.stringify({
        SPDisplaysDataType: [
          { _name: 'GPU 0', spdisplays_ndrvs: [macDisplay({ _name: 'A' })] },
          { _name: 'GPU 1', spdisplays_ndrvs: [macDisplay({ _name: 'B' })] },
          { _name: 'Headless GPU' }, // no attached displays
        ],
      }),
  });

  const Identities = await Mod.GetDisplayIdentities();
  assert.deepEqual(
    Identities.map((I) => I.Name),
    ['A', 'B']
  );
});

test('macOS returns nothing rather than throwing on unusable output', async () => {
  for (const [Label, Output] of [
    ['system_profiler missing', null],
    ['empty output', ''],
    ['not JSON', 'system_profiler: command not found'],
    ['unexpected top level', JSON.stringify({ SPDisplaysDataType: 'nope' })],
    ['null top level', JSON.stringify({})],
  ]) {
    const { Mod } = load({ platform: 'darwin', command: () => Output });
    assert.deepEqual(await Mod.GetDisplayIdentities(), [], Label);
  }
});

test('macOS JSON of the wrong shape yields no displays', async () => {
  // Valid JSON in a shape system_profiler never prints. Each level (the root,
  // a GPU, its display list) has to be checked rather than read as `any`.
  for (const [Label, Output] of [
    ['null', 'null'],
    ['an array', '[]'],
    ['a number', '5'],
    ['a string', '"Apple M4"'],
    ['GPUs that are not objects', JSON.stringify({ SPDisplaysDataType: [null, 5, 'gpu', []] })],
    ['a GPU with no display list', JSON.stringify({ SPDisplaysDataType: [{ _name: 'M4' }] })],
    [
      'a display list that is not an array',
      JSON.stringify({ SPDisplaysDataType: [{ spdisplays_ndrvs: { _name: 'Studio Display' } }] }),
    ],
  ]) {
    const { Mod } = load({ platform: 'darwin', command: () => Output });
    assert.deepEqual(await Mod.GetDisplayIdentities(), [], Label);
  }
});

test('a macOS display entry that is not an object still counts as an unidentified display', async () => {
  // Unchanged from before the parser was typed: every entry in the list is one
  // display, so a malformed entry yields an identity with nothing in it rather
  // than vanishing, and positional matching still lines up with Electron's list.
  const { Mod } = loadMac([null, 7, macDisplay()]);

  const Identities = await Mod.GetDisplayIdentities();
  assert.equal(Identities.length, 3);
  for (const Empty of Identities.slice(0, 2)) {
    assert.deepEqual(Empty, {
      Fingerprint: null,
      Manufacturer: null,
      Product: null,
      Name: null,
      Serial: null,
      ConnectorKey: null,
      Width: null,
      Height: null,
      Primary: false,
    });
  }
  assert.equal(Identities[2].Fingerprint, 'mac:610:a050:0x1a2b3c4d');
});

// ===========================================================================
// Linux
// ===========================================================================

/** A valid 128-byte EDID block the real parser accepts. */
function edid({ manufacturer = 'DEL', productCode = 0xa1b2, serial = 0x11223344 } = {}) {
  const Buf = Buffer.alloc(128, 0);
  for (let i = 1; i <= 6; i += 1) Buf[i] = 0xff;

  // Manufacturer: three 5-bit letters, 'A' = 1.
  const Bits =
    ((manufacturer.charCodeAt(0) - 64) << 10) |
    ((manufacturer.charCodeAt(1) - 64) << 5) |
    (manufacturer.charCodeAt(2) - 64);
  Buf[8] = (Bits >> 8) & 0x7f;
  Buf[9] = Bits & 0xff;

  Buf.writeUInt16LE(productCode, 10);
  Buf.writeUInt32LE(serial, 12);
  Buf[16] = 10;
  Buf[17] = 34;

  let Sum = 0;
  for (let i = 0; i < 127; i += 1) Sum = (Sum + Buf[i]) & 0xff;
  Buf[127] = (256 - Sum) & 0xff;
  return Buf;
}

function loadLinux(connectors) {
  const files = {};
  const Entries = [];
  for (const [Name, Spec] of Object.entries(connectors)) {
    Entries.push(Name);
    // Joined the way the resolver joins them, so the fixture is found whichever
    // separator the machine running the test uses: on Windows path.join turns
    // these into \sys\class\drm\..., and the resolver's logic is the same.
    const Dir = path.join('/sys/class/drm', Name);
    if (Spec.status !== undefined) files[path.join(Dir, 'status')] = Spec.status;
    if (Spec.edid !== undefined) files[path.join(Dir, 'edid')] = Spec.edid;
    if (Spec.modes !== undefined) files[path.join(Dir, 'modes')] = Spec.modes;
  }
  return load({ platform: 'linux', dirs: { '/sys/class/drm': Entries }, files });
}

test('Linux reads the EDID of each connected connector', async () => {
  const { Mod } = loadLinux({
    'card0-DP-1': { status: 'connected\n', edid: edid(), modes: '3840x2160\n1920x1080\n' },
  });

  const [Identity] = await Mod.GetDisplayIdentities();

  assert.equal(Identity.Manufacturer, 'DEL');
  assert.equal(Identity.Product, 0xa1b2);
  assert.equal(Identity.ConnectorKey, 'linux:DP-1', 'the card prefix must be stripped');
  assert.equal(Identity.Width, 3840);
  assert.equal(Identity.Height, 2160);
  assert.ok(Identity.Fingerprint);
});

test('Linux skips the card entries and the disconnected connectors', async () => {
  // A disconnected connector still has an `edid` node holding the LAST panel
  // that was plugged into it. Reading it would resurrect a monitor that is no
  // longer there, and a critical-display alert would never fire.
  const { Mod } = loadLinux({
    card0: {}, // no '-' - the card itself, not a connector
    'card0-DP-1': { status: 'connected', edid: edid({ manufacturer: 'DEL' }) },
    'card0-HDMI-A-1': { status: 'disconnected', edid: edid({ manufacturer: 'ACR' }) },
    'card0-DP-2': { status: 'unknown', edid: edid({ manufacturer: 'BNQ' }) },
  });

  const Identities = await Mod.GetDisplayIdentities();
  assert.deepEqual(
    Identities.map((I) => I.Manufacturer),
    ['DEL']
  );
});

test('Linux treats an unreadable status as connected and lets the EDID decide', async () => {
  // Some drivers expose no status node at all; refusing those would lose real
  // monitors, and an absent EDID already filters out the empty connectors.
  const { Mod } = loadLinux({ 'card0-DP-1': { edid: edid() } });

  const Identities = await Mod.GetDisplayIdentities();
  assert.equal(Identities.length, 1);
  assert.equal(Identities[0].ConnectorKey, 'linux:DP-1');
});

test('Linux skips a connector with a missing or empty EDID node', async () => {
  const { Mod } = loadLinux({
    'card0-DP-1': { status: 'connected' }, // no edid node
    'card0-DP-2': { status: 'connected', edid: Buffer.alloc(0) },
    'card0-DP-3': { status: 'connected', edid: edid() },
  });

  const Identities = await Mod.GetDisplayIdentities();
  assert.deepEqual(
    Identities.map((I) => I.ConnectorKey),
    ['linux:DP-3']
  );
});

test('Linux tolerates a missing or unparseable native mode', async () => {
  const { Mod } = loadLinux({
    'card0-DP-1': { status: 'connected', edid: edid() }, // no modes node
    'card0-DP-2': { status: 'connected', edid: edid({ serial: 2 }), modes: 'garbage\n' },
  });

  const Identities = await Mod.GetDisplayIdentities();
  assert.equal(Identities.length, 2);
  for (const Identity of Identities) {
    assert.equal(Identity.Width, null);
    assert.equal(Identity.Height, null);
  }
});

test('Linux returns nothing when /sys/class/drm is unreadable', async () => {
  // No DRM subsystem, or a container without it mounted.
  const { Mod } = load({ platform: 'linux', dirs: {} });
  assert.deepEqual(await Mod.GetDisplayIdentities(), []);
});

test('Linux never reports a display as primary', async () => {
  // /sys exposes no such concept, so the matcher's primary pass has to be a
  // no-op here rather than guessing at the first connector.
  const { Mod } = loadLinux({ 'card0-DP-1': { status: 'connected', edid: edid() } });
  assert.equal((await Mod.GetDisplayIdentities())[0].Primary, false);
});

// ===========================================================================
// Dispatch
// ===========================================================================

test('each platform is routed to its own resolver', async () => {
  const Seen = [];
  for (const Platform of ['darwin', 'win32']) {
    const { Mod } = load({
      platform: Platform,
      command: (cmd) => {
        Seen.push(cmd);
        return null;
      },
    });
    await Mod.GetDisplayIdentities();
  }
  assert.deepEqual(Seen, ['system_profiler', 'powershell.exe']);
});

test('an unrecognised platform reports no identities and runs nothing', async () => {
  // FreeBSD, or anything Electron grows support for later: no resolver is
  // better than the wrong one.
  const { Mod, commands } = load({
    platform: 'aix',
    command: () => 'should never be called',
  });

  assert.deepEqual(await Mod.GetDisplayIdentities(), []);
  assert.equal(commands.length, 0);
});

test('GetDisplayIdentities never throws, whatever the OS does', async () => {
  // The caller has no useful recovery - it just falls back to session ids - so
  // the contract is a resolved empty array, never a rejection.
  const { Mod } = load({
    platform: 'darwin',
    command: () => {
      throw new Error('spawn EPERM');
    },
  });

  await assert.doesNotReject(() => Mod.GetDisplayIdentities());
});

test('the probe is bounded by a timeout so a hung tool cannot stall display reporting', async () => {
  // system_profiler and PowerShell can both hang for minutes on a broken
  // machine; display state is reported on a heartbeat and cannot wait.
  const Mac = load({ platform: 'darwin', command: () => null });
  await Mac.Mod.GetDisplayIdentities();
  assert.ok(Mac.commands[0].options.timeout > 0);

  const Win = load({ platform: 'win32', command: () => null });
  await Win.Mod.GetDisplayIdentities();
  assert.ok(Win.commands[0].options.timeout >= Mac.commands[0].options.timeout);

  // A console window flashing up on a show machine mid-performance is its own
  // kind of failure.
  assert.equal(Win.commands[0].options.windowsHide, true);
});

// ===========================================================================
// Physical size helpers
// ===========================================================================

test('physical size multiplies the logical size by the scale factor', async () => {
  const { Mod } = load({});
  const { physicalWidth, physicalHeight } = Mod._internal;

  assert.equal(physicalWidth({ Width: 1920, ScaleFactor: 2 }), 3840);
  assert.equal(physicalHeight({ Height: 1080, ScaleFactor: 2 }), 2160);
  assert.equal(physicalWidth({ Width: '2560', ScaleFactor: 1.5 }), 3840);
  assert.equal(physicalHeight({ Height: 1440, ScaleFactor: 1.5 }), 2160);
});

test('a missing or nonsensical scale factor is treated as 1, never as 0', async () => {
  // A zero would collapse every physical size to 0, which the matcher reads as
  // "no size known" and silently degrades to positional order.
  const { Mod } = load({});
  const { physicalWidth } = Mod._internal;

  for (const Scale of [undefined, null, 0, -2, NaN, Infinity, 'big']) {
    assert.equal(physicalWidth({ Width: 1920, ScaleFactor: Scale }), 1920, `scale ${Scale}`);
  }
});

test('an unknown size is 0, not NaN', async () => {
  const { Mod } = load({});
  const { physicalWidth, physicalHeight } = Mod._internal;

  for (const Display of [null, undefined, {}, { Width: 'wide' }, { Width: null }]) {
    assert.equal(physicalWidth(Display), 0);
    assert.equal(physicalHeight(Display), 0);
  }
});
