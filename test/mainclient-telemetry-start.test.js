const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks, createSilentLogger, createNoServerTrust } = require('./test-helpers');

// Which connection the monitors report to. There is one of each, given a socket
// a few seconds after that connects; the first connection to a server that
// encrypts is replaced by one over TLS within those seconds.

const dist = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p);
const REAL_UTILS = require(dist('Utils', 'index.js'));
const MONITORS = [
  'ProcessMonitor',
  'NetworkMonitor',
  'AudioMonitor',
  'PowerMonitor',
  'TemperatureMonitor',
  'StorageMonitor',
  'ServiceMonitor',
];

function load() {
  const Started = [];
  // Each wait in the sequence, let through one at a time.
  const Waits = [];
  const monitor = (Name) => ({
    Manager: {
      Start: async (Socket) => void Started.push([Name, Socket.name]),
      Stop: () => {},
      RequestSample: () => {},
    },
  });
  const { StartTelemetry } = loadWithMocks(dist('MainClient', 'telemetry.js'), {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../Config': { Config: { Application: { Version: 'test' } } },
    '../OS': { Manager: {} },
    '../USBMonitor': { Manager: { GetUSBDevices: async () => [null, []] } },
    '../DisplayMonitor': { Manager: { GetDisplays: async () => [null, []] } },
    '../ScriptManager': { Manager: {} },
    '../ServerCapabilities': { Manager: { SupportsDeltas: () => false } },
    '../ServerTrust': createNoServerTrust(),
    '../Utils': { ...REAL_UTILS, Wait: () => new Promise((resolve) => Waits.push(resolve)) },
    ...Object.fromEntries(MONITORS.map((Name) => [`../${Name}`, monitor(Name)])),
  });
  const Reports = [];
  const start = (name, stillWanted, servicesAccepted = Promise.resolve()) =>
    StartTelemetry(
      { name },
      {
        Heartbeat: async () => void Reports.push([name, 'Heartbeat']),
        SysInfo: async () => void Reports.push([name, 'SysInfo']),
        ReportNetworkInterfaces: async () => void Reports.push([name, 'NetworkInterfaces']),
      },
      stillWanted,
      servicesAccepted
    );
  const next = async () => {
    Waits.shift()();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { start, next, Waits, Started, Reports };
}

test('a connection that stands gets its reports, and then every monitor', async () => {
  const { start, next, Started, Reports } = load();
  const Done = start('first', () => true);
  for (let i = 0; i < 4; i++) await next();
  await Done;
  assert.deepEqual(
    Reports.map(([, Name]) => Name),
    ['Heartbeat', 'SysInfo', 'NetworkInterfaces']
  );
  assert.deepEqual(
    Started,
    MONITORS.map((Name) => [Name, 'first'])
  );
});

test('one replaced meanwhile, at any point, never gets the monitors', async () => {
  for (let After = 0; After < 4; After++) {
    const { start, next, Waits, Started } = load();
    let Current = 'plain';
    const Plain = start('plain', () => Current === 'plain');
    for (let i = 0; i < After; i++) await next();
    Current = 'secure';
    const Secure = start('secure', () => Current === 'secure');
    while (Waits.length > 0) await next();
    await Promise.all([Plain, Secure]);
    assert.deepEqual(
      Started,
      MONITORS.map((Name) => [Name, 'secure']),
      `replaced after ${After} of the waits`
    );
  }
});

test('one that goes while the first monitor starts gets none of the others', async () => {
  const { start, next, Started } = load();
  let Asked = 0;
  // Asked after each of the four waits, and again between the monitors.
  const Done = start('plain', () => (Asked += 1) <= 4);
  for (let i = 0; i < 4; i++) await next();
  await Done;
  assert.deepEqual(Started, [['ProcessMonitor', 'plain']]);
});

test('the services wait for a server that takes them, however late it says so', async () => {
  const { start, next, Started } = load();
  let Accept;
  let Current = 'first';
  const run = async (name) => {
    const Accepted = new Promise((resolve) => (Accept = resolve));
    const Done = start(name, () => Current === name, Accepted);
    for (let i = 0; i < 4; i++) await next();
    await Done;
    await new Promise((resolve) => setImmediate(resolve));
  };
  const services = () => Started.filter(([Name]) => Name === 'ServiceMonitor');
  // An older server never says it.
  await run('first');
  assert.deepEqual(services(), []);
  Accept();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(services(), [['ServiceMonitor', 'first']]);

  Current = 'second';
  await run('second');
  Current = 'third';
  Accept();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(services().length, 1, 'its connection has gone meanwhile');
});
