const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

// TemperatureMonitor: sensor readings and macOS thermal pressure, reported as
// `Temperatures`.
//
// This file: the monitor through a scripted sampler (what it reports, and when),
// the samplers' dispatch (nvidia-smi beside the platform's own source, macOS
// thermal pressure), and the resident nvidia-smi. Each platform's source is
// exercised through its parser in temperature-monitor-sources.test.js.

const DIST = path.join(__dirname, '..', 'dist', 'Modules', 'TemperatureMonitor');
const loggerStub = { CreateLogger: () => createSilentLogger() };

// ---------------------------------------------------------------------------
// The monitor
// ---------------------------------------------------------------------------

function loadMonitor({ powerMonitor = null, platform } = {}) {
  const state = {
    next: {
      Ok: true,
      Reading: {
        Backend: 'hwmon',
        Sensors: [{ Name: 'coretemp Package id 0', Kind: 'cpu', Celsius: 60 }],
        ThermalState: null,
      },
    },
    disposals: 0,
  };
  const intervals = [];
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  global.setInterval = (callback, ms) => {
    const handle = { callback, ms, unref() {} };
    intervals.push(handle);
    return handle;
  };
  global.clearInterval = (handle) => {
    const index = intervals.indexOf(handle);
    if (index !== -1) intervals.splice(index, 1);
  };
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (platform) Object.defineProperty(process, 'platform', { value: platform });
  const mod = loadWithMocks(path.join(DIST, 'index.js'), {
    electron: powerMonitor ? { powerMonitor } : {},
    './samplers': {
      CollectTemperatures: async () => state.next,
      DisposeTemperatureSamplers: () => {
        state.disposals += 1;
      },
    },
    '../Logger': loggerStub,
  });
  return {
    ...mod,
    state,
    intervals,
    restore: () => {
      global.setInterval = originalSetInterval;
      global.clearInterval = originalClearInterval;
      if (platform) Object.defineProperty(process, 'platform', originalPlatform);
    },
  };
}

function fakeSocket() {
  const emits = [];
  return { connected: true, emits, emit: (event, payload) => emits.push([event, payload]) };
}

async function flush() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('BuildSnapshot: sensors are ok; macOS thermal pressure alone is ok; nothing is unsupported', () => {
  const H = loadMonitor();
  try {
    const { BuildSnapshot, _internal } = H;
    const ok = BuildSnapshot(H.state.next, 'linux', 7);
    assert.deepEqual(ok, {
      SampledAt: 7,
      Status: { State: 'ok', Message: null, Platform: 'linux', Backend: 'hwmon' },
      Sensors: [{ Name: 'coretemp Package id 0', Kind: 'cpu', Celsius: 60 }],
      ThermalState: null,
    });

    const mac = BuildSnapshot(
      { Ok: true, Reading: { Backend: null, Sensors: [], ThermalState: 'fair' } },
      'darwin',
      7
    );
    assert.deepEqual(mac.Status, {
      State: 'ok',
      Message: 'macOS reports thermal pressure only.',
      Platform: 'darwin',
      Backend: 'thermal-state',
    });
    assert.equal(mac.ThermalState, 'fair');

    const macUnknown = BuildSnapshot(
      { Ok: true, Reading: { Backend: null, Sensors: [], ThermalState: null } },
      'darwin',
      7
    );
    assert.equal(macUnknown.Status.State, 'unsupported');

    const windows = BuildSnapshot(
      { Ok: true, Reading: { Backend: null, Sensors: [], ThermalState: null } },
      'win32',
      7
    );
    assert.equal(windows.Status.State, 'unsupported');
    assert.equal(windows.Status.Message, _internal.UNSUPPORTED_MESSAGES.win32);
    assert.match(windows.Status.Message, /LibreHardwareMonitor/);

    const failed = BuildSnapshot({ Ok: false, Error: new Error('host died') }, 'win32', 7);
    assert.equal(failed.Status.State, 'error');
    assert.equal(failed.Status.Message, 'host died');
  } finally {
    H.restore();
  }
});

test('HasMeaningfulChange: a degree or more, a new sensor, or a new thermal state', () => {
  const H = loadMonitor();
  try {
    const { HasMeaningfulChange, BuildSnapshot } = H;
    const snap = (sensors, thermal = null) =>
      BuildSnapshot(
        { Ok: true, Reading: { Backend: 'hwmon', Sensors: sensors, ThermalState: thermal } },
        'linux',
        1
      );
    const base = snap([{ Name: 'cpu', Kind: 'cpu', Celsius: 60 }]);
    assert.equal(HasMeaningfulChange(null, base), true);
    assert.equal(
      HasMeaningfulChange(base, snap([{ Name: 'cpu', Kind: 'cpu', Celsius: 60.9 }])),
      false
    );
    assert.equal(
      HasMeaningfulChange(base, snap([{ Name: 'cpu', Kind: 'cpu', Celsius: 61 }])),
      true
    );
    assert.equal(
      HasMeaningfulChange(base, snap([{ Name: 'cpu', Kind: 'cpu', Celsius: 59 }])),
      true
    );
    assert.equal(
      HasMeaningfulChange(
        base,
        snap([
          { Name: 'cpu', Kind: 'cpu', Celsius: 60 },
          { Name: 'gpu', Kind: 'gpu', Celsius: 40 },
        ])
      ),
      true
    );
    assert.equal(
      HasMeaningfulChange(base, snap([{ Name: 'cpu', Kind: 'cpu', Celsius: 60 }], 'serious')),
      true
    );
  } finally {
    H.restore();
  }
});

test('reports on start, holds back sub-degree jitter, and keeps alive', async () => {
  const H = loadMonitor();
  const realNow = Date.now;
  let now = 5_000_000;
  Date.now = () => now;
  try {
    const socket = fakeSocket();
    await H.Manager.Start(socket);
    assert.deepEqual(
      socket.emits.map(([event]) => event),
      ['Temperatures']
    );

    // Creeping up by half a degree per poll: reported once it has moved a whole
    // degree from what the server was last told, not never.
    for (const celsius of [60.5, 61.0]) {
      H.state.next = {
        Ok: true,
        Reading: {
          Backend: 'hwmon',
          Sensors: [{ Name: 'coretemp Package id 0', Kind: 'cpu', Celsius: celsius }],
          ThermalState: null,
        },
      };
      now += 30_000;
      H.intervals[0].callback();
      await flush();
    }
    assert.equal(socket.emits.length, 2);
    assert.equal(socket.emits[1][1].Sensors[0].Celsius, 61);

    now += 60_000;
    H.intervals[0].callback();
    await flush();
    assert.equal(socket.emits.length, 3, 'keepalive');
    H.Manager.Dispose();
    assert.equal(H.intervals.length, 0);
  } finally {
    Date.now = realNow;
    H.restore();
  }
});

test('macOS: a thermal state change is reported at once; the listener never stacks', async () => {
  const powerMonitor = new EventEmitter();
  const H = loadMonitor({ powerMonitor, platform: 'darwin' });
  try {
    H.state.next = { Ok: true, Reading: { Backend: null, Sensors: [], ThermalState: 'nominal' } };
    const socket = fakeSocket();
    await H.Manager.Start(socket);
    H.Manager.Stop();
    await H.Manager.Start(socket);
    assert.equal(powerMonitor.listenerCount('thermal-state-change'), 1);

    H.state.next = { Ok: true, Reading: { Backend: null, Sensors: [], ThermalState: 'serious' } };
    powerMonitor.emit('thermal-state-change', { state: 'serious' });
    await flush();
    const last = socket.emits[socket.emits.length - 1][1];
    assert.equal(last.ThermalState, 'serious');

    H.Manager.Dispose();
    assert.equal(powerMonitor.listenerCount('thermal-state-change'), 0);
  } finally {
    H.restore();
  }
});

// ---------------------------------------------------------------------------
// Sampler dispatch: nvidia-smi and thermal state
// ---------------------------------------------------------------------------

function loadSamplers({
  windows,
  thermalState = 'nominal',
  nvidia = [{ Name: 'GPU 0 (NVIDIA GeForce RTX 3080)', Kind: 'gpu', Celsius: 55 }],
} = {}) {
  const runs = [];
  const stops = [];
  const mod = loadWithMocks(path.join(DIST, 'samplers.js'), {
    '../Logger': loggerStub,
    electron: {
      powerMonitor: {
        on() {},
        removeListener() {},
        getCurrentThermalState: () => thermalState,
      },
    },
    './windows': {
      CollectWindowsTemperatures: async () => windows,
      DisposeWindowsTemperatures: () => {},
    },
    './nvidia': {
      Nvidia: {
        Read: async () => {
          runs.push('read');
          return [null, nvidia];
        },
        Stop: () => stops.push('stop'),
      },
    },
  });
  return { ...mod, runs, stops };
}

test('nvidia-smi GPUs are added when the source has none, and skipped when it has one', async () => {
  const withoutGpu = loadSamplers({
    windows: [
      null,
      { Backend: 'thermalzone-perf', Sensors: [{ Name: 'CPUZ', Kind: 'cpu', Celsius: 55 }] },
    ],
  });
  const first = await withoutGpu.CollectTemperatures('win32');
  assert.equal(first.Ok, true);
  assert.equal(first.Reading.Backend, 'thermalzone-perf+nvidia-smi');
  assert.deepEqual(
    first.Reading.Sensors.map((s) => [s.Name, s.Kind]),
    [
      ['CPUZ', 'cpu'],
      ['GPU 0 (NVIDIA GeForce RTX 3080)', 'gpu'],
    ]
  );

  const withGpu = loadSamplers({
    windows: [
      null,
      {
        Backend: 'librehardwaremonitor',
        Sensors: [{ Name: 'GPU Core', Kind: 'gpu', Celsius: 48 }],
      },
    ],
  });
  const second = await withGpu.CollectTemperatures('win32');
  assert.equal(second.Reading.Backend, 'librehardwaremonitor');
  assert.equal(withGpu.runs.length, 0, 'the same card is not listed twice');
  assert.deepEqual(withGpu.stops, ['stop'], 'and the resident nvidia-smi is not kept for it');
});

test('nvidia-smi alone is enough to report; without it, nothing is unsupported, not an error', async () => {
  const gpuOnly = loadSamplers({ windows: [null, { Backend: null, Sensors: [] }] });
  const reading = await gpuOnly.CollectTemperatures('win32');
  assert.equal(reading.Reading.Backend, 'nvidia-smi');

  const nothing = loadSamplers({ windows: [null, { Backend: null, Sensors: [] }], nvidia: [] });
  const empty = await nothing.CollectTemperatures('win32');
  assert.equal(empty.Ok, true);
  assert.deepEqual(empty.Reading.Sensors, []);
});

// ---------------------------------------------------------------------------
// The resident nvidia-smi
// ---------------------------------------------------------------------------

function fakeNvidia({ path: exe = 'nvidia-smi', onSpawn, runOnce } = {}) {
  const spawned = [];
  const onces = [];
  let now = 1_000_000;
  const { CreateNvidiaReader } = loadWithMocks(path.join(DIST, 'nvidia.js'), {
    '../Logger': loggerStub,
    '../Utils/process-priority': { LowerChildPriority() {} },
  });
  const reader = CreateNvidiaReader({
    Find: () => exe,
    Now: () => now,
    Spawn: (command, args) => {
      const child = new EventEmitter();
      child.args = args;
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.stderr = new EventEmitter();
      child.stderr.resume = () => {};
      child.kill = () => {
        child.killed = true;
      };
      spawned.push(child);
      if (onSpawn) onSpawn(child);
      return child;
    },
    RunOnce: async (command, args) => {
      onces.push(args);
      return runOnce ? runOnce() : [null, '0, NVIDIA RTX A4000, 50\n'];
    },
  });
  return { reader, spawned, onces, advance: (ms) => (now += ms) };
}

test('nvidia-smi runs once, in its loop mode, and samples read its latest rows', async () => {
  const N = fakeNvidia({
    onSpawn: (child) =>
      setImmediate(() =>
        child.stdout.emit('data', '0, NVIDIA RTX A4000, 51\n1, NVIDIA RTX A4000, 6')
      ),
  });
  const [err, first] = await N.reader.Read();
  assert.equal(err, null);
  assert.deepEqual(first, [{ Name: 'GPU 0 (NVIDIA RTX A4000)', Kind: 'gpu', Celsius: 51 }]);
  assert.deepEqual(N.spawned[0].args.slice(-2), ['-l', '30']);

  // The rest of the second row, then the loop's next print.
  N.spawned[0].stdout.emit('data', '2\n0, NVIDIA RTX A4000, 53\n');
  const [, second] = await N.reader.Read();
  assert.deepEqual(
    second.map((sensor) => sensor.Celsius),
    [53, 62]
  );
  assert.equal(N.spawned.length, 1, 'no process per sample');
  assert.equal(N.onces.length, 0);

  N.reader.Stop();
  assert.equal(N.spawned[0].killed, true);
  assert.equal(N.reader.IsRunning(), false);
});

test('a loop that prints nothing drops back to the one-shot query', async () => {
  const N = fakeNvidia({
    onSpawn: (child) => setImmediate(() => child.emit('exit', 9)),
  });
  const [err, gpus] = await N.reader.Read();
  assert.equal(err, null);
  assert.equal(gpus[0].Celsius, 50);
  assert.equal(N.onces.length, 1);
  await N.reader.Read();
  assert.equal(N.spawned.length, 1, 'the loop is not retried once it proved unusable');
  assert.equal(N.onces.length, 2);
});

test('a failing nvidia-smi is not asked again for ten minutes', async () => {
  const N = fakeNvidia({
    onSpawn: (child) => setImmediate(() => child.emit('exit', 9)),
    runOnce: () => [new Error('NVIDIA-SMI has failed'), null],
  });
  const [err] = await N.reader.Read();
  assert.match(err.message, /failed/);
  assert.deepEqual(await N.reader.Read(), [null, []]);
  assert.equal(N.onces.length, 1);
  N.advance(10 * 60 * 1000);
  await N.reader.Read();
  assert.equal(N.onces.length, 2);
});

test('stale rows restart the loop; no nvidia-smi installed means no GPUs and no spawn', async () => {
  const N = fakeNvidia({
    onSpawn: (child) => setImmediate(() => child.stdout.emit('data', '0, GPU, 40\n')),
  });
  await N.reader.Read();
  N.advance(5 * 60 * 1000);
  const [, gpus] = await N.reader.Read();
  assert.equal(N.spawned.length, 2, 'a wedged loop is replaced');
  assert.equal(N.spawned[0].killed, true);
  assert.equal(gpus[0].Celsius, 40);
  N.reader.Stop();

  const none = fakeNvidia({ path: null });
  assert.deepEqual(await none.reader.Read(), [null, []]);
  assert.equal(none.spawned.length, 0);
});

test('macOS reads thermal pressure from Electron; "unknown" is null; other platforms never', async () => {
  const fair = loadSamplers({ thermalState: 'fair' });
  assert.equal(fair.ReadThermalState('darwin'), 'fair');
  const macReading = await fair.CollectTemperatures('darwin');
  assert.deepEqual(macReading.Reading, { Backend: null, Sensors: [], ThermalState: 'fair' });

  const unknown = loadSamplers({ thermalState: 'unknown' });
  assert.equal(unknown.ReadThermalState('darwin'), null);
  assert.equal(fair.ReadThermalState('win32'), null);
});
