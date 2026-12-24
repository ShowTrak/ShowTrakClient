const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Exercises src/UI/js/app/lib/status-models.ts - the status derivations for the
// client config window, extracted from main.ts (which was 0%).
//
// This window is frequently the only thing a venue tech looks at on a client
// PC. Every rule here answers "is this machine actually doing its job", and
// every one of them fails silently: a green badge over a dead socket, or a
// hidden permission warning, makes a broken client look healthy.

const MODELS_PATH = path.join(
  __dirname,
  '..',
  'dist-test',
  'UI',
  'js',
  'app',
  'lib',
  'status-models.js'
);

const {
  GetAdoptionBadgeModel,
  GetServerStatusMessage,
  GetProcessMonitorWarningModel,
  GetAppUpdatePercent,
  GetAppUpdateStatusText,
  GetManualServerModel,
  GetProfileServerModel,
  ReadManualServerEntry,
  DEFAULT_SERVER_PORT,
} = require(MODELS_PATH);

const adopted = (O = {}) => ({ Adopted: true, Server: { IP: '10.0.0.10', Port: 3000 }, ...O });
const recovery = (State, Message = '') => ({ State, Message });

// --- Adoption badge ---------------------------------------------------------

test('an unadopted client reads as pending, whatever the recovery status says', () => {
  // A client with no server cannot be connected to one. A stale recovery status
  // must never be able to paint "Adopted, Connected" over an unadopted machine.
  for (const Profile of [
    null,
    undefined,
    {},
    { Adopted: false },
    { Adopted: true },
    { Server: { IP: '10.0.0.10' } },
  ]) {
    const Model = GetAdoptionBadgeModel(Profile, recovery('reconnected', 'Recovered'));
    assert.equal(Model.label, 'Pending Adoption', `profile ${JSON.stringify(Profile)}`);
    assert.equal(Model.tone, 'info');
  }
});

test('an adopted client with a healthy connection reads as connected', () => {
  for (const Recovery of [null, undefined, recovery('idle'), recovery('idle', '  ')]) {
    const Model = GetAdoptionBadgeModel(adopted(), Recovery);
    assert.equal(Model.label, 'Adopted, Connected', `recovery ${JSON.stringify(Recovery)}`);
    assert.equal(Model.tone, 'ok');
  }
});

test('a client mid-recovery reads as disconnected, in red', () => {
  // The case that matters: the operator must be able to tell across a room that
  // this machine has lost its server.
  for (const State of ['primaryfailed', 'discovering', 'validatingidentity', 'recoveryfailed']) {
    const Model = GetAdoptionBadgeModel(adopted(), recovery(State, 'Searching for server'));
    assert.equal(Model.label, 'Adopted, Disconnected', `state ${State}`);
    assert.equal(Model.tone, 'danger');
  }
});

test('a completed recovery reads as connected again', () => {
  const Model = GetAdoptionBadgeModel(adopted(), recovery('reconnected', 'Recovered connection'));
  assert.equal(Model.label, 'Adopted, Connected');
});

test('state matching is case-insensitive', () => {
  // Recovery states are pushed as PascalCase on the wire ('PrimaryFailed').
  assert.equal(
    GetAdoptionBadgeModel(adopted(), recovery('Reconnected', 'Recovered')).label,
    'Adopted, Connected'
  );
  assert.equal(
    GetAdoptionBadgeModel(adopted(), recovery('PrimaryFailed', 'Unreachable')).label,
    'Adopted, Disconnected'
  );
});

test('a state with no message never reads as disconnected', () => {
  // A bare state with nothing to say is not evidence of a fault, and showing red
  // with an empty banner would leave the operator with nothing to act on.
  assert.equal(
    GetAdoptionBadgeModel(adopted(), recovery('primaryfailed', '')).label,
    'Adopted, Connected'
  );
});

test('a non-string recovery message does not throw', () => {
  for (const Message of [null, undefined, 42, {}, []]) {
    assert.doesNotThrow(() => GetAdoptionBadgeModel(adopted(), { State: 'x', Message }));
  }
});

// --- The message under the status --------------------------------------------

test('a healthy client has nothing to add to its status', () => {
  for (const Recovery of [null, undefined, recovery('idle'), recovery('idle', 'ignored')]) {
    assert.equal(
      GetServerStatusMessage(adopted(), Recovery),
      null,
      `recovery ${JSON.stringify(Recovery)}`
    );
  }
});

test('a client with no server never claims to be connected to one', () => {
  // The old banner read "Connected to ShowTrak Server." whenever there was no
  // recovery to report, which includes a client nobody has adopted yet.
  for (const Profile of [null, undefined, {}, { Adopted: false }, { Adopted: true }]) {
    for (const Recovery of [null, recovery('idle'), recovery('connectingprimary', '  ')]) {
      assert.equal(
        GetServerStatusMessage(Profile, Recovery),
        'Waiting to be adopted in ShowTrak Server.'
      );
    }
  }
});

test('the message says what the client is doing, adopted or not', () => {
  const Recovery = recovery('Discovering', ' Searching for ShowTrak Server for adoption… ');
  for (const Profile of [adopted(), { Adopted: false }]) {
    assert.equal(
      GetServerStatusMessage(Profile, Recovery),
      'Searching for ShowTrak Server for adoption…'
    );
  }
});

test('the message shows the recovery the badge hides', () => {
  // Deliberate asymmetry with the badge: 'reconnected' counts as connected for
  // the badge, but the message still reports what happened, so a recovery does
  // not silently vanish before anyone notices it occurred.
  const Recovery = recovery('reconnected', 'Recovered connection to 10.0.0.9:3000');
  assert.equal(GetAdoptionBadgeModel(adopted(), Recovery).label, 'Adopted, Connected');
  assert.equal(
    GetServerStatusMessage(adopted(), Recovery),
    'Recovered connection to 10.0.0.9:3000'
  );
});

test('a disconnected client always says something about it', () => {
  // Red with nothing under it would leave the operator with nothing to act on.
  for (const State of ['primaryfailed', 'discovering', 'recoveryfailed', 'validatingidentity']) {
    for (const Message of ['Something is wrong', '', '   ']) {
      const Badge = GetAdoptionBadgeModel(adopted(), recovery(State, Message));
      const Text = GetServerStatusMessage(adopted(), recovery(State, Message));
      assert.equal(Badge.tone === 'danger', Text !== null, `state ${State} "${Message}"`);
    }
  }
});

// --- Application monitoring warning ----------------------------------------

test('a permission failure is surfaced with actionable text', () => {
  // On macOS this needs an explicit grant. Without the warning the client
  // reports an empty application list forever while looking healthy, so every
  // critical-application alert silently stops working.
  const Model = GetProcessMonitorWarningModel({ State: 'permission_denied', Message: null });
  assert.equal(Model.visible, true);
  assert.match(Model.text, /permissions/i);
  assert.match(Model.text, /ShowTrak Client/);
});

test('a specific failure message is preferred over the generic one', () => {
  const Model = GetProcessMonitorWarningModel({
    State: 'error',
    Message: 'ps command not found',
  });
  assert.equal(Model.visible, true);
  assert.equal(Model.text, 'ps command not found');
});

test('the warning is hidden for every state the operator cannot act on', () => {
  // 'unknown' before the first sample, and 'ok' when it is working. Showing a
  // warning for either would train the operator to ignore it.
  for (const State of ['ok', 'unknown', '', null, undefined, 'something-new']) {
    const Model = GetProcessMonitorWarningModel({ State, Message: 'ignored' });
    assert.equal(Model.visible, false, `state ${JSON.stringify(State)}`);
    assert.equal(Model.text, '');
  }
  assert.equal(GetProcessMonitorWarningModel(null).visible, false);
});

test('warning state matching is case-insensitive', () => {
  assert.equal(GetProcessMonitorWarningModel({ State: 'PERMISSION_DENIED' }).visible, true);
  assert.equal(GetProcessMonitorWarningModel({ State: 'Error' }).visible, true);
});

test('a whitespace-only message falls back to the generic text', () => {
  const Model = GetProcessMonitorWarningModel({ State: 'error', Message: '   ' });
  assert.match(Model.text, /permissions/i);
});

// --- App update status ------------------------------------------------------

test('every update state produces a distinct status line', () => {
  const Cases = [
    [{ state: 'checking' }, /Checking for updates/],
    [{ state: 'available', info: { version: '3.14.0' } }, /Update available: 3\.14\.0/],
    [{ state: 'downloading', percent: 42.9 }, /Downloading update… 42%/],
    [{ state: 'downloaded' }, /Restarting to apply/],
    [{ state: 'installing' }, /Installing update/],
    [{ state: 'installed' }, /Restarting/],
    [{ state: 'none' }, /No updates available/],
    [{ state: 'error', error: 'signature mismatch' }, /Update error: signature mismatch/],
  ];

  const Seen = new Set();
  for (const [Payload, Pattern] of Cases) {
    const Text = GetAppUpdateStatusText(Payload);
    assert.match(Text, Pattern, `state ${Payload.state}`);
    assert.ok(!Seen.has(Text), `state ${Payload.state} duplicates another status line`);
    Seen.add(Text);
  }
});

test('an available update falls back through version, tag, then a generic label', () => {
  assert.match(
    GetAppUpdateStatusText({ state: 'available', info: { version: '3.14.0' } }),
    /3\.14\.0/
  );
  assert.match(
    GetAppUpdateStatusText({ state: 'available', info: { tag: 'v3.14.0' } }),
    /v3\.14\.0/
  );
  assert.match(GetAppUpdateStatusText({ state: 'available', info: {} }), /Update available/);
  assert.match(GetAppUpdateStatusText({ state: 'available' }), /Update available/);
});

test('download progress is floored to a whole percent and never NaN', () => {
  assert.match(GetAppUpdateStatusText({ state: 'downloading' }), /0%/);
  assert.match(GetAppUpdateStatusText({ state: 'downloading', percent: 99.99 }), /99%/);
  assert.match(GetAppUpdateStatusText({ state: 'downloading', percent: null }), /0%/);
});

test('an update error always names something', () => {
  assert.match(GetAppUpdateStatusText({ state: 'error' }), /Unknown error/);
  assert.match(GetAppUpdateStatusText({ state: 'error', error: '' }), /Unknown error/);
});

test('an installation that cannot update itself reads as an error with what to do', () => {
  assert.equal(
    GetAppUpdateStatusText({
      state: 'error',
      error:
        'This Linux package cannot update itself. Download the new package from showtrak.co.uk and install it.',
      info: { reason: 'linux_updates_unavailable' },
    }),
    'Update error: This Linux package cannot update itself. Download the new package from showtrak.co.uk and install it.'
  );
});

test('a payload with no state is treated as "no updates"', () => {
  assert.equal(GetAppUpdateStatusText({}), 'No updates available.');
});

test('an unusable payload leaves the panel alone rather than clearing it', () => {
  // Null means "do not touch": a malformed push must not wipe a message the
  // operator is part-way through reading.
  for (const Payload of [null, undefined, 'nope', 42]) {
    assert.equal(GetAppUpdateStatusText(Payload), null, `payload ${JSON.stringify(Payload)}`);
  }
  assert.equal(GetAppUpdateStatusText({ state: 'a-state-from-the-future' }), null);
});

test('an array payload reads as "no updates" - behaviour preserved from main.ts', () => {
  // `typeof [] === 'object'`, so an array passes the guard and its absent
  // `state` falls through to 'none'. Carried over deliberately rather than
  // tightened during the extraction: the payload comes from a main-process IPC
  // push that always sends an object, so this is not reachable, and changing it
  // would have made the extraction a behaviour change rather than a move.
  assert.equal(GetAppUpdateStatusText([]), 'No updates available.');
});

test('only a download has a progress bar, always between 0 and 100', () => {
  assert.equal(GetAppUpdatePercent({ state: 'downloading', percent: 43.7 }), 43);
  assert.equal(GetAppUpdatePercent({ state: 'downloading' }), 0);
  assert.equal(GetAppUpdatePercent({ state: 'downloading', percent: 'x' }), 0);
  assert.equal(GetAppUpdatePercent({ state: 'downloading', percent: 140 }), 100);
  assert.equal(GetAppUpdatePercent({ state: 'downloading', percent: -3 }), 0);
  for (const Payload of [null, undefined, 'x', {}, { state: 'checking', percent: 50 }]) {
    assert.equal(GetAppUpdatePercent(Payload), null, JSON.stringify(Payload));
  }
});

// --- Manual server ----------------------------------------------------------

test('a configured manual endpoint is shown as such', () => {
  // This is the only way a client on a routed or VLAN network reaches its
  // server, since mDNS cannot cross the boundary - so it must be unambiguous.
  const Model = GetManualServerModel({ ManualServer: { Host: '192.168.9.5', Port: 4000 } });
  assert.equal(Model.isManual, true);
  assert.equal(Model.host, '192.168.9.5');
  assert.equal(Model.port, 4000);
});

test('a manual endpoint with no port falls back to the default', () => {
  for (const Port of [null, undefined, 0, '', 'nope']) {
    const Model = GetManualServerModel({ ManualServer: { Host: '192.168.9.5', Port } });
    assert.equal(Model.port, DEFAULT_SERVER_PORT, `port ${JSON.stringify(Port)}`);
  }
});

test('no manual endpoint reads as automatic, with empty fields', () => {
  for (const Profile of [
    null,
    undefined,
    {},
    { ManualServer: null },
    { ManualServer: {} },
    { ManualServer: { Host: '' } },
    { ManualServer: { Port: 4000 } },
  ]) {
    const Model = GetManualServerModel(Profile);
    assert.equal(Model.isManual, false, `profile ${JSON.stringify(Profile)}`);
    assert.equal(Model.host, '');
    assert.equal(Model.port, DEFAULT_SERVER_PORT);
  }
});

test('a port-only manual entry never reads as configured', () => {
  // A host is what makes an endpoint reachable; a port alone is a half-filled
  // form, and showing it as Manual would suggest the client is pinned somewhere
  // it is not.
  const Model = GetManualServerModel({ ManualServer: { Port: 4000 } });
  assert.equal(Model.isManual, false);
  assert.equal(Model.port, DEFAULT_SERVER_PORT, 'the orphan port must not be presented as live');
});

test('a typed address is trimmed, and an empty port means the default', () => {
  assert.deepEqual(ReadManualServerEntry('  10.0.0.5 ', ' 3100 '), {
    ok: true,
    host: '10.0.0.5',
    port: 3100,
  });
  assert.deepEqual(ReadManualServerEntry('show-server.lan', '  '), {
    ok: true,
    host: 'show-server.lan',
    port: DEFAULT_SERVER_PORT,
  });
});

test('an address that cannot be used says what to change', () => {
  assert.deepEqual(ReadManualServerEntry('   ', '3000'), {
    ok: false,
    error: 'Enter the server IP address or hostname.',
  });
  // Number() reads '3e3' and '0x10' as ports; somebody typing them did not mean one.
  for (const Port of ['0', '65536', '-1', '30.5', 'x', '3e3', '0x10', '30 00']) {
    assert.deepEqual(
      ReadManualServerEntry('10.0.0.5', Port),
      { ok: false, error: 'Enter a valid port between 1 and 65535.' },
      `port ${Port}`
    );
  }
});

// --- GetProfileServerModel ------------------------------------------------
//
// Extracted alongside the change that stopped ApplyProfile building the profile
// panel with jQuery .html() and template interpolation of server-supplied values.
// The decision "is there an endpoint worth showing" now lives here so it is
// covered, leaving main.ts as thin .text() calls.

test('an adopted profile with a complete endpoint shows it', () => {
  const Model = GetProfileServerModel({
    Adopted: true,
    UUID: 'uuid-1',
    Server: { IP: '10.0.0.5', Port: 3000 },
  });
  assert.deepEqual(Model, { server: '10.0.0.5:3000', uuid: 'uuid-1' });
});

test('an IPv6 address is bracketed, so its last group does not read as the port', () => {
  const server = (IP) =>
    GetProfileServerModel({ Adopted: true, Server: { IP, Port: 3000 } }).server;
  assert.equal(server('fe80::1'), '[fe80::1]:3000');
  assert.equal(server('[fe80::1]'), '[fe80::1]:3000');
});

test('an unadopted profile shows no endpoint, but still shows its UUID', () => {
  // The UUID is how an operator matches this machine to a pending-adoption row on
  // the server, so it must survive the unadopted state.
  assert.deepEqual(GetProfileServerModel({ Adopted: false, UUID: 'uuid-2' }), {
    server: 'No Server Set',
    uuid: 'uuid-2',
  });
});

test('adopted but with no Server block reads as no server, not as a blank endpoint', () => {
  // A torn write or a reset mid-flight can leave Adopted true with Server missing.
  // A blank there would read as "connected to nothing".
  for (const Profile of [
    { Adopted: true, UUID: 'u' },
    { Adopted: true, UUID: 'u', Server: null },
  ]) {
    assert.equal(GetProfileServerModel(Profile).server, 'No Server Set', JSON.stringify(Profile));
  }
});

test('a partially written endpoint is labelled rather than shown blank', () => {
  const server = (Server) => GetProfileServerModel({ Adopted: true, Server }).server;
  assert.equal(server({ Port: 3000 }), 'Unknown IP:3000');
  assert.equal(server({ IP: '10.0.0.5' }), '10.0.0.5:Unknown Port');
});

test('GetProfileServerModel survives a missing profile', () => {
  for (const Profile of [null, undefined, {}]) {
    assert.deepEqual(GetProfileServerModel(Profile), { server: 'No Server Set', uuid: '' });
  }
});

test('GetProfileServerModel always returns strings, never raw numbers', () => {
  const Model = GetProfileServerModel({
    Adopted: true,
    UUID: 12345,
    Server: { IP: 167772165, Port: 3000 },
  });
  assert.equal(typeof Model.server, 'string');
  assert.equal(typeof Model.uuid, 'string');
});

// --- Run as Administrator ----------------------------------------------------
//
// GetElevationModel: the section of the config window that says whether the
// server can run things as administrator here, and holds the buttons that
// install and remove the helper that lets it. Installing gives every program
// running as this account a way to administrator rights, so what the section
// says, and when, is the only warning anybody at the machine gets.

const { GetElevationModel } = require(MODELS_PATH);

const elevation = (O = {}) => ({
  Mode: 'none',
  CanInstall: false,
  CanRemove: false,
  Detail: 'Not installed. Scripts and Live Terminal sessions run as this account.',
  ManualCommand: null,
  Busy: false,
  ...O,
});
const MANUAL_COMMAND = "sudo sh '/home/op/.local/share/ShowTrakClient/Profile/install.sh'";
// Every status the main process can send, and some it should not.
const everyElevationStatus = () => {
  const All = [null, undefined];
  for (const Mode of ['none', 'helper', 'native', 'something-new']) {
    for (const CanInstall of [false, true]) {
      for (const CanRemove of [false, true]) {
        for (const Busy of [false, true]) {
          for (const ManualCommand of [null, MANUAL_COMMAND]) {
            All.push(elevation({ Mode, CanInstall, CanRemove, Busy, ManualCommand }));
          }
        }
      }
    }
  }
  return All;
};

test('before the system has answered, the section says it is checking and offers nothing', () => {
  for (const Status of [null, undefined]) {
    assert.deepEqual(GetElevationModel(Status), {
      badge: { label: 'Checking', tone: 'muted' },
      hint: 'Checking...',
      consequence: null,
      showInstall: false,
      showRemove: false,
      busy: false,
      manualCommand: null,
    });
  }
});

test('a machine that cannot have the helper says why, and offers nothing to press', () => {
  const Detail = 'This machine has no sudo, so there is nothing to start the helper with.';
  const Model = GetElevationModel(elevation({ Detail }));
  assert.deepEqual(Model.badge, { label: 'Off', tone: 'muted' });
  assert.equal(Model.hint, Detail);
  assert.equal(Model.showInstall, false);
  assert.equal(Model.showRemove, false);
  assert.equal(Model.manualCommand, null);
  // Nothing can be installed, so there is nothing to warn about.
  assert.equal(Model.consequence, null);
});

test('a machine that can install the helper shows the button and what pressing it gives away', () => {
  const Model = GetElevationModel(elevation({ CanInstall: true, ManualCommand: MANUAL_COMMAND }));
  assert.deepEqual(Model.badge, { label: 'Off', tone: 'muted' });
  assert.equal(Model.showInstall, true);
  assert.equal(Model.showRemove, false);
  assert.equal(Model.busy, false);
  assert.equal(Model.manualCommand, MANUAL_COMMAND);
  // Both halves of it: what the server can then do, and what anything else
  // running as this account can.
  assert.match(Model.consequence, /ShowTrak Server can run scripts and Live Terminal sessions/);
  assert.match(Model.consequence, /as administrator/);
  assert.match(Model.consequence, /Any program running as this user account/);
  assert.match(Model.consequence, /without a password/);
});

test('with only a command to run by hand, there is no button but the warning still shows', () => {
  // A desktop with no way to ask for approval: the command is the way in, and
  // whoever runs it is installing the same thing.
  const Model = GetElevationModel(elevation({ ManualCommand: MANUAL_COMMAND }));
  assert.equal(Model.showInstall, false);
  assert.equal(Model.showRemove, false);
  assert.equal(Model.manualCommand, MANUAL_COMMAND);
  assert.equal(
    Model.consequence,
    GetElevationModel(elevation({ CanInstall: true, ManualCommand: MANUAL_COMMAND })).consequence
  );
});

test('an installed helper reads as on, with the way to remove it and the warning kept up', () => {
  const Detail =
    'Installed. The server can run scripts and Live Terminal sessions as administrator here.';
  const Model = GetElevationModel(elevation({ Mode: 'helper', CanRemove: true, Detail }));
  assert.deepEqual(Model.badge, { label: 'On', tone: 'ok' });
  assert.equal(Model.hint, Detail);
  assert.equal(Model.showRemove, true);
  assert.equal(Model.showInstall, false);
  assert.match(Model.consequence, /While the helper is installed/);
  assert.match(Model.consequence, /any program running as this user account/);
  assert.match(Model.consequence, /without a password/);
});

test('rights this app did not give are not its to remove, or to warn about', () => {
  // An account that already has sudo without a password: on, and nothing here
  // changed how well the machine is protected.
  const Model = GetElevationModel(elevation({ Mode: 'helper', CanRemove: false }));
  assert.deepEqual(Model.badge, { label: 'On', tone: 'ok' });
  assert.equal(Model.showRemove, false);
  assert.equal(Model.showInstall, false);
  assert.equal(Model.consequence, null);
});

test('an app that is itself running as administrator is on, with nothing to install or remove', () => {
  const Detail = 'ShowTrak Client is itself running as administrator.';
  for (const O of [{}, { CanInstall: true, CanRemove: true, ManualCommand: MANUAL_COMMAND }]) {
    const Model = GetElevationModel(elevation({ Mode: 'native', Detail, ...O }));
    assert.deepEqual(Model.badge, { label: 'On', tone: 'ok' });
    assert.equal(Model.hint, Detail);
    assert.equal(Model.showInstall, false);
    assert.equal(Model.showRemove, false);
    assert.equal(Model.consequence, null);
    assert.equal(Model.manualCommand, null);
  }
});

test('once it is on, the command to install it by hand is not shown', () => {
  for (const Mode of ['helper', 'native']) {
    const Model = GetElevationModel(elevation({ Mode, ManualCommand: MANUAL_COMMAND }));
    assert.equal(Model.manualCommand, null, Mode);
    assert.equal(Model.showInstall, false, Mode);
  }
});

test('while approval is being waited for, the button that was pressed stays where it was', () => {
  // The status sent while waiting has both buttons switched off. A section
  // that loses its button mid-install reads as broken.
  const Installing = GetElevationModel(
    elevation({ Busy: true, CanInstall: false, ManualCommand: MANUAL_COMMAND })
  );
  assert.equal(Installing.busy, true);
  assert.equal(Installing.showInstall, true);
  assert.equal(Installing.showRemove, false);
  assert.equal(Installing.hint, 'Waiting for approval on this machine...');
  assert.notEqual(Installing.consequence, null, 'the warning stays up while they decide');
  assert.deepEqual(Installing.badge, { label: 'Off', tone: 'muted' });

  const Removing = GetElevationModel(elevation({ Mode: 'helper', Busy: true, CanRemove: false }));
  assert.equal(Removing.busy, true);
  assert.equal(Removing.showRemove, true);
  assert.equal(Removing.showInstall, false);
  assert.equal(Removing.hint, 'Waiting for approval on this machine...');
  assert.match(Removing.consequence, /While the helper is installed/);
});

test('waiting never makes a button appear that was not there', () => {
  // Nothing to install here, and nothing of this app's to press on a machine
  // that is already on by itself.
  const Nothing = GetElevationModel(elevation({ Busy: true }));
  assert.equal(Nothing.showInstall, false);
  assert.equal(Nothing.showRemove, false);
  assert.equal(Nothing.busy, true);
  const Native = GetElevationModel(
    elevation({ Mode: 'native', Busy: true, ManualCommand: MANUAL_COMMAND })
  );
  assert.equal(Native.showInstall, false);
  assert.equal(Native.showRemove, false);
});

test('not being busy is said as such, whatever stands in for false', () => {
  for (const Busy of [false, undefined, null, 0, '']) {
    const Model = GetElevationModel(elevation({ Busy, Detail: 'Not installed.' }));
    assert.equal(Model.busy, false, `busy ${JSON.stringify(Busy)}`);
    assert.equal(Model.hint, 'Not installed.');
  }
});

test('a mode this window does not know reads as off', () => {
  for (const Mode of ['something-new', '', null, undefined, 'Helper', 'NATIVE', 1]) {
    const Model = GetElevationModel(elevation({ Mode, CanRemove: true }));
    assert.deepEqual(Model.badge, { label: 'Off', tone: 'muted' }, `mode ${Mode}`);
    assert.equal(Model.showRemove, false, `mode ${Mode}`);
  }
});

test('a status with nothing to say falls back to checking, and never throws', () => {
  for (const Detail of ['', '   ', null, undefined, 42, {}, []]) {
    assert.equal(GetElevationModel(elevation({ Detail })).hint, 'Checking...');
  }
  assert.equal(GetElevationModel(elevation({ Detail: '  Installed.  ' })).hint, 'Installed.');
  assert.doesNotThrow(() => GetElevationModel({}));
  assert.deepEqual(GetElevationModel({}).badge, { label: 'Off', tone: 'muted' });
});

test('a command that is blank or not text is no command', () => {
  for (const ManualCommand of ['', '   ', null, undefined, 42, {}, ['sudo']]) {
    const Model = GetElevationModel(elevation({ ManualCommand }));
    assert.equal(Model.manualCommand, null, JSON.stringify(ManualCommand));
    assert.equal(Model.consequence, null, JSON.stringify(ManualCommand));
    // And nothing for a wait to hold a button in place for.
    assert.equal(GetElevationModel(elevation({ ManualCommand, Busy: true })).showInstall, false);
  }
});

test('the two buttons never show together, and neither shows without its warning', () => {
  for (const Status of everyElevationStatus()) {
    const Model = GetElevationModel(Status);
    const Label = JSON.stringify(Status);
    assert.equal(Model.showInstall && Model.showRemove, false, Label);
    if (Model.showInstall || Model.showRemove || Model.manualCommand !== null) {
      assert.equal(typeof Model.consequence, 'string', Label);
      assert.ok(Model.consequence.length > 0, Label);
    }
    // Install belongs to a machine that is off; remove to an installed helper.
    if (Model.showInstall) assert.equal(Model.badge.label, 'Off', Label);
    if (Model.showRemove) assert.equal(Model.badge.label, 'On', Label);
    assert.equal(typeof Model.hint, 'string', Label);
    assert.ok(Model.hint.length > 0, Label);
  }
});

test('the administrator dot is lit only when it is on', () => {
  for (const Status of everyElevationStatus()) {
    const { badge } = GetElevationModel(Status);
    assert.equal(badge.tone, badge.label === 'On' ? 'ok' : 'muted', JSON.stringify(Status));
  }
});

test('nothing the section says has an em dash in it', () => {
  // Built from its number so this file does not contain one either.
  const EmDash = String.fromCodePoint(8212);
  let Checked = 0;
  for (const Status of everyElevationStatus()) {
    const Model = GetElevationModel(Status);
    for (const Text of [Model.badge.label, Model.hint, Model.consequence]) {
      if (Text === null) continue;
      assert.equal(Text.includes(EmDash), false, Text);
      Checked += 1;
    }
  }
  assert.ok(Checked > 0);
});
