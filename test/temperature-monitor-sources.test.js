const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const { createFakePowerShell } = require('./helpers/fake-powershell');

// TemperatureMonitor: sensor readings and macOS thermal pressure, reported as
// `Temperatures`.
//
// This file: every source exercised through its parser with fixtures in the
// shape the platform produces - LibreHardwareMonitor's WMI rows, the ACPI
// thermal-zone counters in tenths of a kelvin, sysfs millidegrees, nvidia-smi
// CSV - with the rules they share, and on Windows the PowerShell host and the
// remembered source. The monitor, its samplers and the resident nvidia-smi are
// in temperature-monitor.test.js.

const DIST = path.join(__dirname, '..', 'dist', 'Modules', 'TemperatureMonitor');
const loggerStub = { CreateLogger: () => createSilentLogger() };

const loadShared = () => loadWithMocks(path.join(DIST, 'sensors.js'), { '../Logger': loggerStub });
const loadWindows = (mocks = {}) =>
  loadWithMocks(path.join(DIST, 'windows.js'), { '../Logger': loggerStub, ...mocks });
const loadLinux = () => loadWithMocks(path.join(DIST, 'linux.js'), { '../Logger': loggerStub });

// ---------------------------------------------------------------------------
// Shared rules
// ---------------------------------------------------------------------------

test('SanitizeSensors drops implausible readings, rounds, de-duplicates and caps', () => {
  const { SanitizeSensors, MAX_REPORTED_SENSORS } = loadShared();
  const out = SanitizeSensors([
    { Name: 'CPU Package', Kind: 'cpu', Celsius: 61.26 },
    { Name: 'Unplugged header', Kind: 'other', Celsius: -128 },
    { Name: 'Broken', Kind: 'other', Celsius: 255 },
    { Name: 'NaN', Kind: 'other', Celsius: Number.NaN },
    { Name: 'acpitz', Kind: 'system', Celsius: 27.8 },
    { Name: 'acpitz', Kind: 'system', Celsius: 29.94 },
  ]);
  assert.deepEqual(out, [
    { Name: 'CPU Package', Kind: 'cpu', Celsius: 61.3 },
    { Name: 'acpitz', Kind: 'system', Celsius: 27.8 },
    { Name: 'acpitz #2', Kind: 'system', Celsius: 29.9 },
  ]);

  const many = Array.from({ length: 50 }, (_, i) => ({
    Name: `S${i}`,
    Kind: 'other',
    Celsius: 40,
  }));
  assert.equal(SanitizeSensors(many).length, MAX_REPORTED_SENSORS);
});

test('KindFromDriver maps Linux drivers and zones', () => {
  const { KindFromDriver } = loadShared();
  for (const driver of ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'x86_pkg_temp']) {
    assert.equal(KindFromDriver(driver), 'cpu', driver);
  }
  for (const driver of ['amdgpu', 'nouveau', 'radeon'])
    assert.equal(KindFromDriver(driver), 'gpu', driver);
  for (const driver of ['nvme', 'drivetemp'])
    assert.equal(KindFromDriver(driver), 'storage', driver);
  assert.equal(KindFromDriver('acpitz'), 'system');
  assert.equal(KindFromDriver('rp1_adc'), 'system');
  assert.equal(KindFromDriver('BAT0'), 'battery');
  assert.equal(KindFromDriver('iwlwifi_1'), 'other');
});

test('KindFromIdentifier maps LibreHardwareMonitor / OpenHardwareMonitor identifiers', () => {
  const { KindFromIdentifier } = loadShared();
  assert.equal(KindFromIdentifier('/intelcpu/0/temperature/0'), 'cpu');
  assert.equal(KindFromIdentifier('/amdcpu/0/temperature/2'), 'cpu');
  assert.equal(KindFromIdentifier('/gpu-nvidia/0/temperature/0'), 'gpu');
  assert.equal(KindFromIdentifier('/nvidiagpu/0/temperature/0'), 'gpu');
  assert.equal(KindFromIdentifier('/nvme/0/temperature/0'), 'storage');
  assert.equal(KindFromIdentifier('/hdd/1/temperature/0'), 'storage');
  assert.equal(KindFromIdentifier('/lpc/nct6798d/temperature/1'), 'other');
});

test('ParseNvidiaSmi reads index, name and temperature, skipping unreadable GPUs', () => {
  const { ParseNvidiaSmi } = loadShared();
  assert.deepEqual(
    ParseNvidiaSmi(
      '0, NVIDIA GeForce RTX 3080, 54\r\n1, NVIDIA RTX A4000, [N/A]\r\n2, Quadro P2000, 41\r\n'
    ),
    [
      { Name: 'GPU 0 (NVIDIA GeForce RTX 3080)', Kind: 'gpu', Celsius: 54 },
      { Name: 'GPU 2 (Quadro P2000)', Kind: 'gpu', Celsius: 41 },
    ]
  );
  assert.deepEqual(ParseNvidiaSmi(''), []);
});

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

test('Windows: LibreHardwareMonitor rows become named, kinded sensors', () => {
  const { ParseWindowsTemperatures, MapWindowsTemperatures } = loadWindows();
  const parsed = ParseWindowsTemperatures(
    JSON.stringify({
      Source: 'librehardwaremonitor',
      Rows: [
        {
          Name: 'CPU Package',
          Value: 62.5,
          Identifier: '/intelcpu/0/temperature/6',
          Hardware: 'Intel Core i7-9700K',
        },
        {
          Name: 'Core #1 Distance to TjMax',
          Value: 38,
          Identifier: '/intelcpu/0/temperature/8',
          Hardware: 'Intel Core i7-9700K',
        },
        {
          Name: 'GPU Core',
          Value: 48,
          Identifier: '/gpu-nvidia/0/temperature/0',
          Hardware: 'NVIDIA GeForce RTX 3080',
        },
        {
          Name: 'Temperature',
          Value: 35,
          Identifier: '/nvme/0/temperature/0',
          Hardware: 'Samsung SSD 980 PRO 1TB',
        },
        {
          Name: 'Temperature #1',
          Value: 33,
          Identifier: '/lpc/nct6798d/temperature/0',
          Hardware: 'Nuvoton NCT6798D',
        },
      ],
    })
  );
  assert.equal(parsed.Source, 'librehardwaremonitor');
  assert.deepEqual(MapWindowsTemperatures(parsed.Source, parsed.Rows), [
    { Name: 'CPU Package', Kind: 'cpu', Celsius: 62.5 },
    { Name: 'GPU Core', Kind: 'gpu', Celsius: 48 },
    // A generic name is qualified with the hardware it belongs to.
    { Name: 'Samsung SSD 980 PRO 1TB Temperature', Kind: 'storage', Celsius: 35 },
    { Name: 'Temperature #1', Kind: 'other', Celsius: 33 },
  ]);
});

test('Windows: thermal-zone counters are tenths of a kelvin', () => {
  const { ParseWindowsTemperatures, MapWindowsTemperatures } = loadWindows();
  const parsed = ParseWindowsTemperatures(
    JSON.stringify({ Source: 'thermalzone-perf', Rows: { Name: '\\_TZ.CPUZ', Value: 3282 } })
  );
  const sensors = MapWindowsTemperatures(parsed.Source, parsed.Rows);
  assert.equal(sensors.length, 1, 'one zone serialised as a bare object is still read');
  assert.equal(sensors[0].Name, 'CPUZ');
  assert.equal(sensors[0].Kind, 'cpu');
  assert.ok(Math.abs(sensors[0].Celsius - 55.05) < 1e-9);

  const acpi = ParseWindowsTemperatures(
    JSON.stringify({
      Source: 'acpi',
      Rows: [
        { Name: 'ACPI\\ThermalZone\\TZ00_0', Value: 3010 },
        { Name: 'ACPI\\ThermalZone\\TZ01_0', Value: 0 },
      ],
    })
  );
  const acpiSensors = MapWindowsTemperatures(acpi.Source, acpi.Rows);
  assert.equal(acpiSensors.length, 1, 'a zone reading 0 K is not a reading');
  assert.equal(acpiSensors[0].Name, 'TZ00_0');
  assert.equal(acpiSensors[0].Kind, 'system');
});

test('Windows: no source is an empty reading; garbage is an error', () => {
  const { ParseWindowsTemperatures, MapWindowsTemperatures } = loadWindows();
  const none = ParseWindowsTemperatures('{"Source":null,"Rows":[]}');
  assert.equal(none.Source, null);
  assert.deepEqual(MapWindowsTemperatures(none.Source, none.Rows), []);
  assert.throws(() => ParseWindowsTemperatures(''));
  assert.throws(() => ParseWindowsTemperatures('Get-CimInstance : Invalid namespace'));
});

test('Windows: the script tries each source in order, each on its own', () => {
  const { WINDOWS_TEMPERATURE_SCRIPT } = loadWindows();
  assert.doesNotMatch(WINDOWS_TEMPERATURE_SCRIPT, /\n/, 'the host evaluates one line per request');
  const order = [
    'root/LibreHardwareMonitor',
    'root/OpenHardwareMonitor',
    'Win32_PerfFormattedData_Counters_ThermalZoneInformation',
    'MSAcpi_ThermalZoneTemperature',
  ].map((needle) => WINDOWS_TEMPERATURE_SCRIPT.indexOf(needle));
  assert.ok(order.every((index) => index !== -1));
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order
  );
  assert.match(WINDOWS_TEMPERATURE_SCRIPT, /ConvertTo-Json -Compress/);
  assert.equal((WINDOWS_TEMPERATURE_SCRIPT.match(/-ErrorAction Stop/g) || []).length >= 4, true);
});

function loadWindowsWith(host, oneShot = () => '{"Source":null,"Rows":[]}') {
  const runs = [];
  const execs = [];
  const { PowerShell } = createFakePowerShell({
    host: (script, { name }) => {
      runs.push({ host: name, script });
      return host(script);
    },
    oneShot: (script, args) => {
      execs.push(['powershell.exe', args]);
      return oneShot(script);
    },
  });
  const mod = loadWindows({ '../PowerShell': PowerShell });
  mod._internal.ResetSourceMemory();
  return { ...mod, runs, execs };
}

test('Windows: reads through the shared WMI host, falling back to a one-shot spawn', async () => {
  let hostAnswer = [null, '{"Source":"acpi","Rows":[{"Name":"TZ00_0","Value":3000}]}'];
  const H = loadWindowsWith(() => hostAnswer);
  const [err, reading] = await H.CollectWindowsTemperatures(1);
  assert.equal(err, null);
  assert.equal(reading.Backend, 'acpi');
  assert.equal(reading.Sensors.length, 1);
  assert.equal(H.runs[0].host, 'PowerShell:WMI');
  assert.equal(H.execs.length, 0);

  H._internal.ResetSourceMemory();
  hostAnswer = [new Error('PowerShell host unavailable'), null];
  const [err2, reading2] = await H.CollectWindowsTemperatures(2);
  assert.equal(err2, null);
  assert.equal(reading2.Backend, null);
  assert.equal(H.execs[0][0], 'powershell.exe');
});

test('Windows: the source that answered is remembered; the ladder is not walked every sample', async () => {
  const answers = {
    librehardwaremonitor: null,
    'thermalzone-perf': { Name: '\\_TZ.CPUZ', Value: 3200 },
  };
  const H = loadWindowsWith((script) => {
    // Answer as the real ladder would: the first listed source with rows wins.
    for (const source of [
      'librehardwaremonitor',
      'openhardwaremonitor',
      'thermalzone-perf',
      'acpi',
    ]) {
      const probed = source.endsWith('hardwaremonitor')
        ? script.includes(
            source === 'librehardwaremonitor' ? 'LibreHardwareMonitor' : 'OpenHardwareMonitor'
          )
        : script.includes(source === 'acpi' ? 'MSAcpi' : 'ThermalZoneInformation');
      if (probed && answers[source]) {
        return JSON.stringify({ Source: source, Rows: [answers[source]] });
      }
    }
    return '{"Source":null,"Rows":[]}';
  });
  const { REPROBE_MS, SOURCE_ORDER } = H._internal;
  const T0 = 1_000_000;

  const [, first] = await H.CollectWindowsTemperatures(T0);
  assert.equal(first.Backend, 'thermalzone-perf');
  assert.equal(H.runs[0].script, H.WINDOWS_TEMPERATURE_SCRIPT, 'the first sample walks the ladder');

  await H.CollectWindowsTemperatures(T0 + 30_000);
  assert.equal(H.runs[1].script, H.BuildTemperatureScript(['thermalzone-perf']));
  assert.doesNotMatch(H.runs[1].script, /LibreHardwareMonitor|MSAcpi/);

  // LibreHardwareMonitor started: noticed at the next re-probe, not before.
  answers.librehardwaremonitor = {
    Name: 'CPU Package',
    Value: 61,
    Identifier: '/intelcpu/0/temperature/0',
  };
  const [, stillZone] = await H.CollectWindowsTemperatures(T0 + REPROBE_MS - 1);
  assert.equal(stillZone.Backend, 'thermalzone-perf');
  const [, upgraded] = await H.CollectWindowsTemperatures(T0 + REPROBE_MS);
  assert.equal(upgraded.Backend, 'librehardwaremonitor');

  // The best source is never re-probed while it answers…
  await H.CollectWindowsTemperatures(T0 + 10 * REPROBE_MS);
  assert.equal(H.runs[H.runs.length - 1].script, H.BuildTemperatureScript([SOURCE_ORDER[0]]));

  // …and when it stops answering (closed), the ladder runs at once.
  answers.librehardwaremonitor = null;
  const before = H.runs.length;
  const [, fellBack] = await H.CollectWindowsTemperatures(T0 + 10 * REPROBE_MS + 30_000);
  assert.equal(fellBack.Backend, 'thermalzone-perf');
  assert.equal(H.runs.length, before + 2);
  assert.equal(H.runs[before + 1].script, H.WINDOWS_TEMPERATURE_SCRIPT);
});

test('Windows: a machine with no readable source is not asked again until the re-probe', async () => {
  const H = loadWindowsWith(() => '{"Source":null,"Rows":[]}');
  const T0 = 1_000_000;
  await H.CollectWindowsTemperatures(T0);
  const [err, reading] = await H.CollectWindowsTemperatures(T0 + 30_000);
  assert.equal(err, null);
  assert.deepEqual(reading, { Backend: null, Sensors: [] });
  assert.equal(H.runs.length, 1);
  await H.CollectWindowsTemperatures(T0 + H._internal.REPROBE_MS);
  assert.equal(H.runs.length, 2);
});

test('Windows: a failed run says nothing about which sources exist', async () => {
  let fail = false;
  const H = loadWindowsWith(() =>
    fail
      ? Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })
      : '{"Source":"acpi","Rows":[{"Name":"TZ00_0","Value":3000}]}'
  );
  await H.CollectWindowsTemperatures(1);
  fail = true;
  const [err] = await H.CollectWindowsTemperatures(2);
  assert.match(err.message, /timed out/);
  assert.equal(H._internal.SourceMemory.Source, 'acpi');
  assert.equal(H.execs.length, 0, 'a timed-out WMI query is not re-run in a cold powershell.exe');
});

// ---------------------------------------------------------------------------
// Linux
// ---------------------------------------------------------------------------

function sysfs(files) {
  const dirs = new Map();
  for (const file of Object.keys(files)) {
    const parts = file.split('/');
    for (let i = 2; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join('/');
      if (!dirs.has(dir)) dirs.set(dir, new Set());
      dirs.get(dir).add(parts[i]);
    }
  }
  return {
    ReadDir: (dir) => {
      if (!dirs.has(dir)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return [...dirs.get(dir)];
    },
    ReadFile: (file) => (file in files ? `${files[file]}\n` : null),
  };
}

test('Linux: hwmon and thermal zones, with labels, kinds and no double-counted zones', () => {
  const { ReadLinuxTemperatures } = loadLinux();
  const reader = sysfs({
    '/sys/class/hwmon/hwmon0/name': 'acpitz',
    '/sys/class/hwmon/hwmon0/temp1_input': '27800',
    '/sys/class/hwmon/hwmon2/name': 'coretemp',
    '/sys/class/hwmon/hwmon2/temp1_input': '61000',
    '/sys/class/hwmon/hwmon2/temp1_label': 'Package id 0',
    '/sys/class/hwmon/hwmon2/temp2_input': '58000',
    '/sys/class/hwmon/hwmon2/temp2_label': 'Core 0',
    '/sys/class/hwmon/hwmon10/name': 'nvme',
    '/sys/class/hwmon/hwmon10/temp1_input': '38850',
    '/sys/class/hwmon/hwmon10/temp1_label': 'Composite',
    '/sys/class/thermal/thermal_zone0/type': 'acpitz',
    '/sys/class/thermal/thermal_zone0/temp': '27800',
    '/sys/class/thermal/thermal_zone1/type': 'x86_pkg_temp',
    '/sys/class/thermal/thermal_zone1/temp': '62000',
    '/sys/class/thermal/cooling_device0/type': 'Processor',
  });
  const { Sensors, Backends } = ReadLinuxTemperatures(reader);
  assert.deepEqual(Sensors, [
    { Name: 'acpitz temp1', Kind: 'system', Celsius: 27.8 },
    { Name: 'coretemp Package id 0', Kind: 'cpu', Celsius: 61 },
    { Name: 'coretemp Core 0', Kind: 'cpu', Celsius: 58 },
    { Name: 'nvme Composite', Kind: 'storage', Celsius: 38.85 },
    // acpitz is already listed through hwmon; x86_pkg_temp is not.
    { Name: 'x86_pkg_temp', Kind: 'cpu', Celsius: 62 },
  ]);
  assert.deepEqual(Backends, ['hwmon', 'thermal']);
});

test('Linux (Raspberry Pi 5): the CPU zone is not listed twice under its hwmon spelling', () => {
  const { ReadLinuxTemperatures } = loadLinux();
  // A Pi 5 with the Active Cooler, on Raspberry Pi OS. The zone is "cpu-thermal"
  // (from the device tree) and the kernel publishes it through hwmon as
  // "cpu_thermal"; rpi_volt (the under-voltage alarm) and pwmfan carry no
  // temperature.
  const reader = sysfs({
    '/sys/class/hwmon/hwmon0/name': 'cpu_thermal',
    '/sys/class/hwmon/hwmon0/temp1_input': '52650',
    '/sys/class/hwmon/hwmon1/name': 'rp1_adc',
    '/sys/class/hwmon/hwmon1/in1_input': '1489',
    '/sys/class/hwmon/hwmon1/temp1_input': '47120',
    '/sys/class/hwmon/hwmon2/name': 'rpi_volt',
    '/sys/class/hwmon/hwmon2/in0_lcrit_alarm': '0',
    '/sys/class/hwmon/hwmon3/name': 'pwmfan',
    '/sys/class/hwmon/hwmon3/fan1_input': '2989',
    '/sys/class/thermal/thermal_zone0/type': 'cpu-thermal',
    '/sys/class/thermal/thermal_zone0/temp': '52650',
    '/sys/class/thermal/cooling_device0/type': 'pwm-fan',
  });
  assert.deepEqual(ReadLinuxTemperatures(reader), {
    Sensors: [
      { Name: 'cpu_thermal temp1', Kind: 'cpu', Celsius: 52.65 },
      { Name: 'rp1_adc temp1', Kind: 'system', Celsius: 47.12 },
    ],
    Backends: ['hwmon'],
  });

  // A kernel built without hwmon for thermal zones still reports the zone.
  const zoneOnly = sysfs({
    '/sys/class/thermal/thermal_zone0/type': 'cpu-thermal',
    '/sys/class/thermal/thermal_zone0/temp': '48300',
  });
  assert.deepEqual(ReadLinuxTemperatures(zoneOnly), {
    Sensors: [{ Name: 'cpu-thermal', Kind: 'cpu', Celsius: 48.3 }],
    Backends: ['thermal'],
  });
});

test('Linux: a machine with neither class reads as no sensors, not an error', () => {
  const { ReadLinuxTemperatures } = loadLinux();
  assert.deepEqual(ReadLinuxTemperatures(sysfs({})), { Sensors: [], Backends: [] });
});

test('Windows: PowerShell 5.1 wrapped-array JSON is still a list of rows', () => {
  const { ParseWindowsTemperatures } = loadWindows();
  const parsed = ParseWindowsTemperatures(
    JSON.stringify({
      Source: 'acpi',
      Rows: {
        value: [
          { Name: 'TZ00_0', Value: 3000 },
          { Name: 'TZ01_0', Value: 3100 },
        ],
        Count: 2,
      },
    })
  );
  assert.equal(parsed.Rows.length, 2);
});
