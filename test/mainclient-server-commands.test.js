const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  loadWithMocks,
  createSilentLogger,
  createNoServerTrust,
  createNoTerminal,
} = require('./test-helpers');

// Utils is pure and side-effect free, so the real module is spread in and only
// Wait is overridden (to avoid real delays). Stubbing Utils wholesale meant that
// adding a helper to it - ReadIdentityToken, ErrorMessage - silently handed the
// module under test an `undefined` function.
const REAL_UTILS = require(path.join(__dirname, '..', 'dist', 'Modules', 'Utils', 'index.js'));

// Exercises the server-command handlers in src/Modules/MainClient/index.ts that
// the existing lifecycle and command tests do not reach.
//
// The module was 83% lines but only 55% branches. Everything here is a command
// the SERVER sends to this machine, so each one is remote control of a show PC:
// update yourself, run this script, show an overlay, forget your adoption. The
// branches that were missing are the ones that decide what happens when the
// socket has gone away mid-command, and how a malformed payload is read.
//
// The recurring property: a handler must never write to a disconnected socket
// (a long update finishes long after the connection dropped) and must never
// take a field from the payload on trust.

const MODULE_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'MainClient', 'index.js');

const IP = '10.0.0.10';
const PORT = 3000;

const loggerStub = {
  CreateLogger: () => createSilentLogger(),
};

/**
 * A fake Socket.IO socket that records emits and replays registered handlers.
 * `scriptsAck` is what it acknowledges GetScripts with.
 */
function createSocket(Options = {}) {
  // Whatever is given, `undefined` included: only leaving it out means a catalog.
  const scriptsAck = 'scriptsAck' in Options ? Options.scriptsAck : [];
  const Handlers = new Map();
  const Emits = [];

  return {
    connected: true,
    volatile: { emit: () => {} },
    on(Event, Callback) {
      Handlers.set(Event, Callback);
    },
    emit(Event, ...Args) {
      Emits.push([Event, ...Args]);
      const Last = Args[Args.length - 1];
      if (Event === 'GetScripts' && typeof Last === 'function') Last(scriptsAck);
      return true;
    },
    disconnect() {},
    emits: Emits,
    /** Invoke a registered server-command handler. */
    trigger: (Event, ...Args) => {
      const Handler = Handlers.get(Event);
      return Handler ? Handler(...Args) : undefined;
    },
    has: (Event) => Handlers.has(Event),
  };
}

/** An AudioMonitor stand-in that records how MainClient drives it. */
function AUDIO_STUB(SetLevel) {
  const Calls = [];
  return {
    Calls,
    Start: async (Socket) => {
      Calls.push(['Start', Socket]);
    },
    Stop: () => {
      Calls.push(['Stop']);
    },
    RequestSample: () => {
      Calls.push(['RequestSample']);
    },
    SetLevel:
      SetLevel ||
      (async (Request) => {
        Calls.push(['SetLevel', Request]);
        return { Success: true, Error: null };
      }),
  };
}

/** A power/temperature monitor stand-in that records its lifecycle calls. */
function MONITOR_STUB() {
  const Calls = [];
  return {
    Calls,
    Start: async (Socket) => {
      Calls.push(['Start', Socket]);
    },
    Stop: () => {
      Calls.push(['Stop']);
    },
    Dispose: () => {
      Calls.push(['Dispose']);
    },
  };
}

/** Boot MainClient against a socket, capturing broadcast traffic. */
async function boot({
  socket = createSocket(),
  execute,
  audio,
  power = MONITOR_STUB(),
  temperature = MONITOR_STUB(),
  display = {},
  usb = {},
  services = {},
  processes = {},
  executionOutput = false,
  scriptManager = {},
} = {}) {
  const Broadcasts = [];
  const OriginalSetInterval = global.setInterval;
  global.setInterval = () => ({});

  let Manager;
  try {
    ({ Manager } = loadWithMocks(MODULE_PATH, {
      '../Logger': loggerStub,
      'socket.io-client': { io: () => socket },
      '../Broadcast': {
        Manager: {
          emit: (Event, ...Args) => Broadcasts.push([Event, ...Args]),
          on: () => {},
        },
      },
      '../OS': {
        Manager: {
          Hostname: 'foh-01',
          OperatingSystem: 'macOS',
          GetVitals: async () => ({}),
          GetMacAddresses: async () => [null, {}],
          GetNetworkInterfaces: async () => [null, []],
          GetLocalIPv4Addresses: () => ['10.0.0.50', '192.168.1.50'],
        },
      },
      '../Config': { Config: { Application: { Version: '3.14.0' } } },
      '../USBMonitor': {
        Manager: {
          GetUSBDevices: async () => [null, []],
          OnUSBConnect: (Callback) => {
            usb.connect = Callback;
          },
          OnUSBDisconnect: (Callback) => {
            usb.disconnect = Callback;
          },
        },
      },
      '../DisplayMonitor': {
        Manager: { GetDisplays: async () => [null, []], OnDisplayChange: () => {}, ...display },
      },
      '../ScriptManager': {
        Manager: {
          SetScripts: async () => {},
          DownloadScripts: async () => {},
          DeleteScripts: async () => {},
          GetLastAppliedDeploymentFingerprint: async () => 'fp',
          Execute: execute || (async () => [null, true]),
          ...scriptManager,
        },
      },
      '../ServerCapabilities': {
        Manager: {
          Probe: () => {},
          Reset: () => {},
          SupportsDeltas: () => false,
          SupportsExecutionOutput: () => executionOutput,
        },
      },
      '../ProcessMonitor': {
        Manager: { Start: async () => {}, Stop: async () => {}, ...processes },
      },
      '../AudioMonitor': { Manager: audio || AUDIO_STUB() },
      '../ServiceMonitor': { Manager: { Start: async () => {}, Stop: () => {}, ...services } },
      '../PowerMonitor': { Manager: power },
      '../TemperatureMonitor': { Manager: temperature },
      '../StorageMonitor': {
        Manager: { Start: async () => {}, Stop: () => {}, RequestSample: () => {} },
      },
      '../NetworkMonitor': { Manager: { Start: async () => {}, Stop: async () => {} } },
      '../Utils': { ...REAL_UTILS, Wait: async () => {} },
      '../ServerTrust': createNoServerTrust(),
      '../Terminal': createNoTerminal(),
      '../ProfileManager': {
        Manager: { GetProfile: async () => ({ Server: { ServerIdentity: 'token' } }) },
      },
    }));

    await Manager.Init('client-uuid', IP, PORT);
  } finally {
    global.setInterval = OriginalSetInterval;
  }

  return { Manager, socket, broadcasts: Broadcasts };
}

const lastBroadcast = (Broadcasts, Event) =>
  [...Broadcasts].reverse().find((B) => B[0] === Event) || null;
const emitsOf = (Socket, Event) => Socket.emits.filter((E) => E[0] === Event);

// --- Identify ---------------------------------------------------------------

test('Identify shows the overlay with this machine’s own details', async () => {
  // The whole point is physically locating this box, so the details must come
  // from the local OS rather than from anything the server sends.
  const { socket, broadcasts } = await boot();

  await socket.trigger('Identify', { Nickname: 'FOH PC' });

  const [, Payload] = lastBroadcast(broadcasts, 'ShowIdentifyOverlay');
  assert.equal(Payload.Hostname, 'foh-01');
  assert.equal(Payload.Nickname, 'FOH PC');
  assert.deepEqual(Payload.IPs, ['10.0.0.50', '192.168.1.50']);
});

test('a blank or missing nickname falls back to null, not an empty overlay', async () => {
  // The overlay renders the hostname as the headline when there is no distinct
  // nickname; an empty string would make it render a blank name instead.
  const { socket, broadcasts } = await boot();

  for (const Payload of [{ Nickname: '   ' }, { Nickname: '' }, { Nickname: 42 }, {}, undefined]) {
    await socket.trigger('Identify', Payload);
    const [, Sent] = lastBroadcast(broadcasts, 'ShowIdentifyOverlay');
    assert.equal(Sent.Nickname, null, `payload ${JSON.stringify(Payload)}`);
    assert.equal(Sent.Hostname, 'foh-01');
  }
});

test('StopIdentify hides the overlay', async () => {
  const { socket, broadcasts } = await boot();
  await socket.trigger('StopIdentify');
  assert.ok(lastBroadcast(broadcasts, 'HideIdentifyOverlay'));
});

// --- Unadopt ----------------------------------------------------------------

test('Unadopt reports the endpoint that rejected us', async () => {
  // The recovery state machine keys off IP and Port to decide whether this
  // rejection concerns the candidate it is currently validating.
  const { socket, broadcasts } = await boot();

  await socket.trigger('Unadopt', { Reason: 'Replaced', ServerIdentity: '  token-2  ' });

  const [, Payload] = lastBroadcast(broadcasts, 'ServerAdoptionRejected');
  assert.equal(Payload.IP, IP);
  assert.equal(Payload.Port, PORT);
  assert.equal(Payload.Reason, 'Replaced');
  assert.equal(Payload.ServerIdentity, 'token-2', 'the identity should be trimmed');
});

test('an Unadopt with no details still rejects cleanly', async () => {
  // A bare unadopt is normal - the operator pressed a button, and there is
  // nothing more to say.
  const { socket, broadcasts } = await boot();

  for (const Info of [undefined, null, {}, { Reason: '' }, { ServerIdentity: 42 }]) {
    await socket.trigger('Unadopt', Info);
    const [, Payload] = lastBroadcast(broadcasts, 'ServerAdoptionRejected');
    assert.equal(Payload.Reason, null, `info ${JSON.stringify(Info)}`);
    assert.equal(Payload.ServerIdentity, null);
  }
});

// --- Software update --------------------------------------------------------

test('UpdateSoftware answers the request it was given', async () => {
  // The server correlates the response by RequestID; answering the wrong one
  // leaves a task pending in the operator's panel forever.
  const { socket, broadcasts } = await boot();

  await socket.trigger('UpdateSoftware', 'req-1');
  const [, Callback] = lastBroadcast(broadcasts, 'UpdateSoftware');
  Callback('update failed');

  assert.deepEqual(emitsOf(socket, 'ScriptExecutionResponse')[0], [
    'ScriptExecutionResponse',
    'req-1',
    'update failed',
  ]);
});

test('a LAN update resolves the feed URL against the server it came from', async () => {
  // The server sends a RELATIVE path; this client turns it into an absolute URL
  // for its own connection. Getting that wrong points the updater at the wrong
  // machine, or at nothing.
  const { socket, broadcasts } = await boot();

  await socket.trigger('UpdateSoftwareFromLAN', 'req-2', {
    FeedPath: '/updates/client/3.14.0/',
    ReleaseVersion: '3.14.0',
  });

  const [, Payload] = lastBroadcast(broadcasts, 'UpdateSoftwareFromLAN');
  assert.equal(Payload.FeedURL, `http://${IP}:${PORT}/updates/client/3.14.0/`);
  assert.equal(Payload.ReleaseVersion, '3.14.0');
});

test('a LAN update with no path falls back to the default feed', async () => {
  const { socket, broadcasts } = await boot();

  for (const Payload of [undefined, {}, { FeedPath: '' }]) {
    await socket.trigger('UpdateSoftwareFromLAN', 'req-3', Payload);
    const [, Sent] = lastBroadcast(broadcasts, 'UpdateSoftwareFromLAN');
    assert.equal(
      Sent.FeedURL,
      `http://${IP}:${PORT}/updates/client/latest/`,
      `payload ${JSON.stringify(Payload)}`
    );
    assert.equal(Sent.ReleaseVersion, null);
  }
});

test('LAN update progress reaches the operator’s panel', async () => {
  const { socket, broadcasts } = await boot();

  await socket.trigger('UpdateSoftwareFromLAN', 'req-4', {});
  const [, , OnProgress, OnDone] = lastBroadcast(broadcasts, 'UpdateSoftwareFromLAN');

  OnProgress(42, 'Downloading');
  assert.deepEqual(emitsOf(socket, 'ScriptExecutionProgress')[0], [
    'ScriptExecutionProgress',
    'req-4',
    42,
    'Downloading',
  ]);

  await OnDone(null);
  assert.deepEqual(emitsOf(socket, 'ScriptExecutionResponse')[0], [
    'ScriptExecutionResponse',
    'req-4',
    null,
  ]);
});

test('a LAN update that finishes after the socket dropped writes nothing', async () => {
  // The realistic case: downloading and installing takes minutes, and the
  // server may well have gone away in between. Emitting on a dead socket is at
  // best noise and at worst an unhandled error inside the updater's callback.
  const { socket, broadcasts } = await boot();

  await socket.trigger('UpdateSoftwareFromLAN', 'req-5', {});
  const [, , OnProgress, OnDone] = lastBroadcast(broadcasts, 'UpdateSoftwareFromLAN');

  socket.connected = false;
  OnProgress(50, 'Installing');
  await OnDone('failed');

  assert.deepEqual(emitsOf(socket, 'ScriptExecutionProgress'), []);
  assert.deepEqual(emitsOf(socket, 'ScriptExecutionResponse'), []);
});

test('an undefined LAN update error is normalised to null', async () => {
  // The server reads a truthy value as failure; undefined would serialise away
  // and could be read as either.
  const { socket, broadcasts } = await boot();

  await socket.trigger('UpdateSoftwareFromLAN', 'req-6', {});
  const [, , , OnDone] = lastBroadcast(broadcasts, 'UpdateSoftwareFromLAN');
  await OnDone(undefined);

  assert.equal(emitsOf(socket, 'ScriptExecutionResponse')[0][2], null);
});

// --- Script catalog ---------------------------------------------------------

test('a malformed or absent script catalog reads as an empty one', async () => {
  // The GetScripts acknowledgement is typed as a list of catalog entries, but it
  // is still checked when it arrives: an ack with nothing in it, or anything but
  // a list, leaves this client with no scripts to offer rather than crashing
  // the code that walks them. A deploy is handed null for it, so that it takes
  // away none of the script files already here.
  for (const Ack of [undefined, null, {}, 'scripts', 7]) {
    const Label = `ack ${JSON.stringify(Ack)}`;
    const Calls = [];
    const socket = createSocket({ scriptsAck: Ack });
    await boot({
      socket,
      scriptManager: {
        SetScripts: async (Scripts) => {
          Calls.push(['SetScripts', Scripts]);
        },
        DownloadScripts: async (...Args) => {
          Calls.push(['DownloadScripts', ...Args]);
        },
      },
    });

    await socket.trigger('connect');
    await socket.trigger('UpdateScripts', 'req-c');
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(
      Calls,
      [
        ['SetScripts', []],
        // Not an empty catalog: a deploy removes the scripts a catalog no
        // longer has, and an answer that went wrong is not "no scripts".
        ['DownloadScripts', IP, PORT, null],
      ],
      Label
    );
    assert.deepEqual(
      emitsOf(socket, 'ScriptExecutionResponse').at(-1),
      ['ScriptExecutionResponse', 'req-c', null],
      Label
    );
  }
});

// --- Script execution -------------------------------------------------------

test('a script failure is reported against its request', async () => {
  const { socket } = await boot({ execute: async () => ['permission denied', false] });

  await socket.trigger('ExecuteScript', 'req-7', 'restart-qlab');

  assert.deepEqual(emitsOf(socket, 'ScriptExecutionResponse')[0], [
    'ScriptExecutionResponse',
    'req-7',
    'permission denied',
    null,
  ]);
});

test('a script success carries its result back', async () => {
  const { socket } = await boot({ execute: async () => [null, 'done'] });

  await socket.trigger('ExecuteScript', 'req-8', 'restart-qlab');

  assert.deepEqual(emitsOf(socket, 'ScriptExecutionResponse')[0], [
    'ScriptExecutionResponse',
    'req-8',
    null,
    'done',
  ]);
});

test('script progress is dropped once the socket is gone', async () => {
  // Same guard as the LAN update: a long script outliving its connection must
  // not keep writing.
  let Report;
  const { socket } = await boot({
    execute: async (_RequestID, _ScriptID, OnProgress) => {
      Report = OnProgress;
      return [null, true];
    },
  });

  await socket.trigger('ExecuteScript', 'req-9', 'slow-script');
  socket.connected = false;
  Report(10, 'Still going');

  assert.deepEqual(emitsOf(socket, 'ScriptExecutionProgress'), []);
});

test('script progress reaches the server while connected', async () => {
  let Report;
  const { socket } = await boot({
    execute: async (_RequestID, _ScriptID, OnProgress) => {
      Report = OnProgress;
      OnProgress(25, 'Starting');
      return [null, true];
    },
  });

  await socket.trigger('ExecuteScript', 'req-10', 'slow-script');
  assert.deepEqual(emitsOf(socket, 'ScriptExecutionProgress')[0], [
    'ScriptExecutionProgress',
    'req-10',
    25,
    'Starting',
  ]);
  assert.equal(typeof Report, 'function');
});

// --- Script console output --------------------------------------------------

test('a server without the console capability is never sent output', async () => {
  // An older server has no handler for ScriptExecutionOutput; the client must
  // not even pass an output reporter in.
  let Reporter = 'unset';
  const { socket } = await boot({
    execute: async (_RequestID, _ScriptID, _OnProgress, _Variables, OnOutput) => {
      Reporter = OnOutput;
      return [null, true];
    },
  });
  await socket.trigger('ExecuteScript', 'req-11', 'chatty');
  assert.equal(Reporter, null);
  assert.deepEqual(emitsOf(socket, 'ScriptExecutionOutput'), []);
});

test('console output reaches a server that shows it, before the result', async () => {
  const { socket } = await boot({
    executionOutput: true,
    execute: async (_RequestID, _ScriptID, _OnProgress, _Variables, OnOutput) => {
      OnOutput('stdout', 'line 1\n');
      OnOutput('stdout', 'line 2\n');
      OnOutput('stderr', 'warning\n');
      return [null, true];
    },
  });
  await socket.trigger('ExecuteScript', 'req-12', 'chatty');
  const Order = socket.emits
    .map(([Event]) => Event)
    .filter((Event) => Event === 'ScriptExecutionOutput' || Event === 'ScriptExecutionResponse');
  assert.deepEqual(Order, ['ScriptExecutionOutput', 'ScriptExecutionResponse']);
  assert.deepEqual(emitsOf(socket, 'ScriptExecutionOutput')[0], [
    'ScriptExecutionOutput',
    'req-12',
    [
      { Stream: 'stdout', Text: 'line 1\nline 2\n' },
      { Stream: 'stderr', Text: 'warning\n' },
    ],
    false,
  ]);
});

// --- Registration -----------------------------------------------------------

test('every server command this client answers is registered', () => {
  // A command the server sends to an unregistered event is silently swallowed
  // by Socket.IO, which surfaces as a task that never completes.
  return boot().then(({ socket }) => {
    for (const Event of [
      'connect',
      'disconnect',
      'connect_error',
      'UpdateSoftware',
      'UpdateSoftwareFromLAN',
      'DeleteScripts',
      'UpdateScripts',
      'Unadopt',
      'ExecuteScript',
      'Identify',
      'StopIdentify',
    ]) {
      assert.ok(socket.has(Event), `${Event} is not handled`);
    }
  });
});

// --- Audio ------------------------------------------------------------------

test('the audio monitor starts on connect and stops on disconnect and terminate', async () => {
  const audio = AUDIO_STUB();
  const { Manager, socket } = await boot({ audio });
  await socket.trigger('connect');
  assert.deepEqual(audio.Calls[0], ['Start', socket]);

  socket.trigger('disconnect');
  assert.ok(audio.Calls.some((Call) => Call[0] === 'Stop'));

  const Before = audio.Calls.filter((Call) => Call[0] === 'Stop').length;
  await Manager.Terminate();
  assert.equal(audio.Calls.filter((Call) => Call[0] === 'Stop').length, Before + 1);
});

test('a failing audio start or stop never breaks the connection lifecycle', async () => {
  const audio = AUDIO_STUB();
  audio.Start = async () => {
    throw new Error('start failed');
  };
  audio.Stop = () => {
    throw new Error('stop failed');
  };
  const { Manager, socket } = await boot({ audio });
  await socket.trigger('connect');
  socket.trigger('disconnect');
  await Manager.Terminate();
});

test('SetAudioLevel hands the request to the monitor and acknowledges its result', async () => {
  const audio = AUDIO_STUB();
  const { socket } = await boot({ audio });
  const Acks = [];
  await socket.trigger('SetAudioLevel', { EndpointID: 'out-1', Volume: 40 }, (Result) =>
    Acks.push(Result)
  );
  assert.deepEqual(audio.Calls[0], ['SetLevel', { EndpointID: 'out-1', Volume: 40 }]);
  assert.deepEqual(Acks, [{ Success: true, Error: null }]);
});

test('SetAudioLevel still acknowledges when the monitor throws', async () => {
  // The ack is the server's only answer; a missing one would leave the operator
  // waiting on a timeout instead of reading the actual failure.
  const audio = AUDIO_STUB(async () => {
    throw new Error('backend exploded');
  });
  const { socket } = await boot({ audio });
  const Acks = [];
  await socket.trigger('SetAudioLevel', { EndpointID: 'x', Muted: true }, (Result) =>
    Acks.push(Result)
  );
  assert.deepEqual(Acks, [{ Success: false, Error: 'backend exploded' }]);
  // A request without an ack callback is applied and dropped quietly.
  await socket.trigger('SetAudioLevel', { EndpointID: 'x', Muted: true });
});

test('ControlService is answered whatever happens, and says how the server is connected', async () => {
  const Asked = [];
  const services = {
    Control: async (...Args) => {
      Asked.push(Args);
      if (!Args[0]) throw new Error('no request');
      return { Success: true, Error: null };
    },
  };
  const { socket } = await boot({ services });
  const Acks = [];
  const Request = { Name: 'Spooler', Scope: 'system', Action: 'stop' };
  await socket.trigger('ControlService', Request, (Result) => Acks.push(Result));
  assert.deepEqual(Asked, [[Request, false]], 'this connection is not encrypted');
  await socket.trigger('ControlService', undefined, (Result) => Acks.push(Result));
  assert.deepEqual(Acks, [
    { Success: true, Error: null },
    { Success: false, Error: 'no request' },
  ]);
  await socket.trigger('ControlService', Request);
});

test('ControlApplication is answered whatever happens, and says how the server is connected', async () => {
  const Asked = [];
  const processes = {
    Control: async (...Args) => {
      Asked.push(Args);
      if (!Args[0]) throw new Error('no request');
      return { Success: false, Error: 'QLab did not stop.', StillRunning: true };
    },
  };
  const { socket } = await boot({ processes });
  const Acks = [];
  const Request = { Name: 'QLab', Action: 'stop' };
  await socket.trigger('ControlApplication', Request, (Result) => Acks.push(Result));
  assert.deepEqual(Asked, [[Request, false]], 'this connection is not encrypted');
  await socket.trigger('ControlApplication', undefined, (Result) => Acks.push(Result));
  assert.deepEqual(Acks, [
    { Success: false, Error: 'QLab did not stop.', StillRunning: true },
    { Success: false, Error: 'no request' },
  ]);
  await socket.trigger('ControlApplication', Request);
});

test('a USB hotplug asks the audio monitor to re-sample, connected or not', async () => {
  const audio = AUDIO_STUB();
  const usb = {};
  const { socket } = await boot({ audio, usb });
  usb.connect({ ProductName: 'Scarlett' });
  usb.disconnect({ ProductName: 'Scarlett' });
  socket.connected = false;
  usb.connect({ ProductName: 'Scarlett' });
  assert.equal(audio.Calls.filter((Call) => Call[0] === 'RequestSample').length, 3);
});

// --- Power, temperatures and display identity ------------------------------

test('power and temperature monitors start on connect, stop on disconnect, and are disposed on terminate', async () => {
  const power = MONITOR_STUB();
  const temperature = MONITOR_STUB();
  let identityDisposals = 0;
  const { Manager, socket } = await boot({
    power,
    temperature,
    display: {
      Dispose: () => {
        identityDisposals += 1;
      },
    },
  });
  await socket.trigger('connect');
  assert.deepEqual(power.Calls, [['Start', socket]]);
  assert.deepEqual(temperature.Calls, [['Start', socket]]);

  // A disconnect only stops them: the power monitor keeps its sleep/wake
  // listeners so the first report after reconnecting carries the timestamps.
  socket.trigger('disconnect');
  assert.deepEqual(power.Calls[1], ['Stop']);
  assert.deepEqual(temperature.Calls[1], ['Stop']);
  assert.equal(identityDisposals, 1, 'the display identity host is released on disconnect');

  // A teardown (service restart) disposes, which also detaches the listeners,
  // so the next Init can never register a second set.
  await Manager.Terminate();
  assert.ok(power.Calls.some((Call) => Call[0] === 'Dispose'));
  assert.ok(temperature.Calls.some((Call) => Call[0] === 'Dispose'));
  assert.ok(identityDisposals >= 2);
});

test('a failing power or temperature monitor never breaks the connection lifecycle', async () => {
  const failing = () => ({
    Start: async () => {
      throw new Error('start failed');
    },
    Stop: () => {
      throw new Error('stop failed');
    },
    Dispose: () => {
      throw new Error('dispose failed');
    },
  });
  const { Manager, socket } = await boot({ power: failing(), temperature: failing() });
  await socket.trigger('connect');
  socket.trigger('disconnect');
  await Manager.Terminate();
});
