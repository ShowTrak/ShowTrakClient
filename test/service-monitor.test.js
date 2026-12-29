const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks, createSilentLogger, createNoElevation } = require('./test-helpers');

// ServiceMonitor: when the machine's services are reported, and how what an
// ordinary account may not see is read through the administrator helper. The
// platform itself is a scripted collector here; service-monitor-windows, -linux
// and -macos test the real ones.

const DIST = path.join(__dirname, '..', 'dist', 'Modules', 'ServiceMonitor');
const POLL = 5000;

const service = (Name, More = {}) => ({
  Name,
  Scope: 'system',
  DisplayName: null,
  State: 'running',
  Startup: 'automatic',
  Pid: 100,
  ExitCode: null,
  ...More,
});

/** Let everything that is ready run; the timers are mocked, promises are not. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

function load(t, elevation = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const Listeners = [];
  const State = {
    Supported: true,
    Services: [service('cron'), service('ssh')],
    Hidden: false,
    AdministratorEveryMs: null,
    Failure: null,
    TakesMs: 0,
    Collected: 0,
    Forgotten: 0,
    AdministratorReads: 0,
  };
  const Collector = {
    Backend: 'scripted',
    IsSupported: async () => State.Supported,
    Collect: async () => {
      State.Collected += 1;
      if (State.TakesMs) t.mock.timers.setTime(Date.now() + State.TakesMs);
      if (State.Failure) return [State.Failure, null];
      const { Services, Hidden, AdministratorEveryMs } = State;
      return [null, { Services, Hidden, AdministratorEveryMs }];
    },
    ReadAsAdministrator: async (Run) => {
      State.AdministratorReads += 1;
      return State.OnAdministrator ? State.OnAdministrator(Run) : null;
    },
    ForgetAdministrator: () => void (State.Forgotten += 1),
  };
  const Elevation = createNoElevation(elevation);
  const { Manager, LimitServices } = loadWithMocks(path.join(DIST, 'index.js'), {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../Broadcast': { Manager: { on: (Event, Listener) => Listeners.push([Event, Listener]) } },
    './administrator': loadWithMocks(path.join(DIST, 'administrator.js'), {
      '../Elevation': Elevation,
    }),
    './linux': { Collector },
    './macos': { Collector },
    './windows': { Collector },
  });
  t.after(() => Manager.Stop());
  const Socket = {
    connected: true,
    Sent: [],
    emit(Event, Payload) {
      this.Sent.push([Event, Payload]);
    },
  };
  /** What was sent since the last call. */
  const sent = () => Socket.Sent.splice(0);
  const pass = async (Ms) => {
    for (let Left = Ms; Left > 0; Left -= 1000) {
      t.mock.timers.tick(Math.min(1000, Left));
      await settle();
    }
  };
  return { Manager, LimitServices, State, Socket, sent, pass, Listeners, Elevation };
}

test('the whole list first, a change as it happens, and a sign of life in between', async (t) => {
  const { Manager, State, Socket, sent, pass } = load(t);
  await Manager.Start(Socket);
  assert.deepEqual(sent(), [
    [
      'Services',
      {
        SampledAt: 1_000_000,
        Status: {
          State: 'ok',
          Message: null,
          Platform: process.platform,
          Backend: 'scripted',
        },
        Administrator: 'not-needed',
        Items: State.Services,
        Truncated: false,
      },
    ],
  ]);

  await pass(POLL * 3);
  assert.equal(State.Collected, 4);
  assert.deepEqual(sent(), []);
  await pass(POLL);
  const [[Event, Alive]] = sent();
  assert.equal(Event, 'ServiceDelta');
  assert.deepEqual([Alive.Changed, Alive.Removed], [[], []]);

  State.Services = [service('Cron', { State: 'stopped', Pid: null }), service('new')];
  await pass(POLL);
  const [[, Delta], ...Rest] = sent();
  assert.equal(Rest.length, 0);
  assert.deepEqual(Delta.Changed, [State.Services[1], State.Services[0]]);
  assert.deepEqual(Delta.Removed, [{ Name: 'ssh', Scope: 'system' }]);
  assert.equal(Delta.Status.State, 'ok');

  // Another process alone is not news: the next report is the sign of life.
  State.Services = [State.Services[0], service('new', { Pid: 200 })];
  await pass(POLL * 3);
  assert.deepEqual(sent(), []);
  await pass(POLL);
  assert.deepEqual(sent()[0][1].Changed, []);
});

test('the whole list again every five minutes', async (t) => {
  const { Manager, Socket, sent, pass } = load(t);
  await Manager.Start(Socket);
  sent();
  await pass(5 * 60 * 1000 - POLL);
  assert.ok(sent().every(([Event]) => Event === 'ServiceDelta'));
  await pass(POLL);
  assert.deepEqual(
    sent().map(([Event]) => Event),
    ['Services']
  );
});

test('a failed read says so, is no empty machine, and is followed by the whole list', async (t) => {
  const { Manager, State, Socket, sent, pass } = load(t);
  await Manager.Start(Socket);
  sent();
  State.Failure = new Error('no answer');
  await pass(POLL);
  const [[Event, Report]] = sent();
  assert.equal(Event, 'Services');
  assert.deepEqual([Report.Status.State, Report.Status.Message], ['error', 'no answer']);
  assert.deepEqual(Report.Items, []);
  await pass(POLL * 3);
  assert.deepEqual(sent(), [], 'said once');
  await pass(POLL);
  assert.equal(sent().length, 1, 'and as a sign of life');
  State.Failure = null;
  await pass(POLL);
  assert.deepEqual(
    sent().map(([Name, { Items }]) => [Name, Items.length]),
    [['Services', 2]]
  );
});

test('a machine without the facility is reported as unsupported', async (t) => {
  const { Manager, State, Socket, sent } = load(t);
  State.Supported = false;
  await Manager.Start(Socket);
  const [[Event, Report]] = sent();
  assert.equal(Event, 'Services');
  assert.equal(Report.Status.State, 'unsupported');
  assert.equal(State.Collected, 0);
});

test('a read that takes long is repeated less often, a stopped monitor not at all', async (t) => {
  const { Manager, State, Socket, sent, pass } = load(t);
  await Manager.Start(Socket);
  State.TakesMs = 600;
  await pass(POLL);
  assert.equal(State.Collected, 2);
  await pass(11_000);
  assert.equal(State.Collected, 2, 'twenty times as long');
  await pass(1000);
  assert.equal(State.Collected, 3);

  sent();
  const { Forgotten } = State;
  Manager.Stop();
  assert.equal(State.Forgotten, Forgotten + 1, 'nor remembers what it read as administrator');
  await pass(60_000);
  assert.equal(State.Collected, 3);
  assert.deepEqual(sent(), []);
});

test('a read that ends on another connection is not reported on it', async (t) => {
  const { Manager, Socket, sent } = load(t);
  const Old = { connected: true, emit: () => assert.fail('the old connection is over') };
  const First = Manager.Start(Old);
  const Second = Manager.Start(Socket);
  await Promise.all([First, Second]);
  assert.equal(sent().length, 1);
});

test('the limit takes what came with the system first', (t) => {
  const { LimitServices } = load(t);
  const { Items, Truncated } = LimitServices(
    [service('b', { BuiltIn: true }), service('z'), service('A'), service('a', { Scope: 'user' })],
    3
  );
  assert.equal(Truncated, true);
  assert.deepEqual(
    Items.map((Entry) => `${Entry.Scope} ${Entry.Name}`),
    ['system A', 'system z', 'user a']
  );
});

const HIDDEN = service('secret', { State: 'unknown', Pid: null, NeedsAdministrator: true });

test('what is hidden, and nothing to read it with', async (t) => {
  const cases = [
    [{}, 'not-installed'],
    [
      { Availability: () => ({ Available: false, Reason: 'unsupported', Mode: null }) },
      'unsupported',
    ],
    [
      {
        Mode: () => 'helper',
        StartFailing: () => true,
        Availability: () => ({ Available: false, Reason: 'start-failed', Mode: null }),
      },
      'start-failed',
    ],
    // Not known yet: nobody is told that something is missing.
    [{ Checked: () => false }, 'used'],
  ];
  for (const [elevation, Expected] of cases) {
    await t.test(Expected, async (t) => {
      const { Manager, State, Socket, sent, pass } = load(t, elevation);
      Object.assign(State, { Services: [HIDDEN], Hidden: true, AdministratorEveryMs: 30_000 });
      await Manager.Start(Socket);
      await pass(60_000);
      assert.equal(sent()[0][1].Administrator, Expected);
      assert.equal(State.AdministratorReads, 0);
      assert.ok(State.Forgotten > 0);
    });
  }
});

test('the client itself as administrator sees everything', async (t) => {
  const { Manager, Socket, sent } = load(t, { Mode: () => 'native' });
  await Manager.Start(Socket);
  assert.equal(sent()[0][1].Administrator, process.platform === 'linux' ? 'not-needed' : 'used');
});

/** A helper whose processes a test drives by hand. */
function helper() {
  const Children = [];
  let Mode = 'helper';
  return {
    Children,
    remove: () => (Mode = null),
    elevation: {
      Mode: () => Mode,
      Availability: () =>
        Mode
          ? { Available: true, Reason: null, Mode }
          : { Available: false, Reason: 'not-installed', Mode: null },
      SpawnPipe: (Request) => {
        const Child = new EventEmitter();
        Object.assign(Child, { Request, stdout: new EventEmitter(), Killed: null });
        Child.kill = (Signal) => void (Child.Killed = Signal);
        Children.push(Child);
        return Child;
      },
    },
  };
}

test('the helper reads what is hidden, at its own pace and in the background', async (t) => {
  const { Children, elevation, remove } = helper();
  const { Manager, State, Socket, sent, pass, Listeners } = load(t, elevation);
  Object.assign(State, { Services: [HIDDEN], Hidden: true, AdministratorEveryMs: 30_000 });
  State.OnAdministrator = async (Run) => {
    const [Failed, Text] = await Run('C:\\Windows\\System32\\sc.exe', ['queryex']);
    if (!Failed) State.Services = [service('secret', { State: Text })];
    return Failed;
  };
  await Manager.Start(Socket);
  assert.equal(sent()[0][1].Administrator, 'used');
  await settle();
  assert.equal(Children.length, 1);
  assert.deepEqual(Children[0].Request, {
    File: 'C:\\Windows\\System32\\sc.exe',
    Args: ['queryex'],
    Cwd: null,
    Env: {},
  });
  // Still starting: the ordinary reads go on, and it is not asked a second time.
  await pass(POLL * 2);
  assert.equal(Children.length, 1);
  Children[0].stdout.emit('data', Buffer.from('run'));
  Children[0].stdout.emit('data', Buffer.from('ning'));
  Children[0].emit('close', 0);
  await pass(POLL);
  assert.equal(sent().at(-1)[1].Changed[0].State, 'running');

  await pass(20_000);
  assert.equal(Children.length, 1);
  await pass(POLL * 2);
  assert.equal(Children.length, 2);

  // One that never answers is given up on.
  await pass(45_000);
  assert.equal(Children[1].Killed, 'SIGKILL');

  // Something about the helper changed: asked at the next read.
  Listeners.find(([Event]) => Event === 'ElevationChanged')[1]();
  await pass(POLL);
  assert.equal(Children.length, 3);
  Children[2].emit('error', new Error('it stopped'));
  remove();
  sent();
  await pass(POLL);
  assert.equal(sent()[0][1].Administrator, 'not-installed');
});

for (const Platform of ['win32', 'linux']) {
  test(`a helper installed without this app is noticed on ${Platform}`, async (t) => {
    const Own = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...Own, value: Platform });
    t.after(() => Object.defineProperty(process, 'platform', Own));
    let Installed = false;
    const { Manager, State, Socket, sent, pass, Elevation } = load(t, {
      Mode: () => (Installed ? 'helper' : null),
      Availability: () => ({
        Available: Installed,
        Reason: Installed ? null : 'not-installed',
        Mode: Installed ? 'helper' : null,
      }),
    });
    const looks = () => Elevation.Calls.filter(([Name]) => Name === 'Refresh').length;
    await Manager.Start(Socket);
    await pass(POLL);
    assert.equal(looks(), 0, 'nothing is hidden, so nobody is waiting for a helper');

    Object.assign(State, { Services: [HIDDEN], Hidden: true, AdministratorEveryMs: 30_000 });
    await pass(50_000);
    // Asking sudo leaves a line in its log every time.
    assert.equal(looks(), Platform === 'win32' ? 1 : 0);
    sent();
    Installed = true;
    await pass(POLL);
    assert.equal(sent().at(-1)[1].Administrator, 'used');
    const Before = looks();
    await pass(120_000);
    assert.equal(looks(), Before);
  });
}

test('the helper is not listened to without end', async (t) => {
  const { Children, elevation } = helper();
  const { Manager, State, Socket } = load(t, elevation);
  Object.assign(State, { Services: [HIDDEN], Hidden: true, AdministratorEveryMs: 30_000 });
  let Outcome = null;
  State.OnAdministrator = async (Run) => ([Outcome] = await Run('x', []));
  await Manager.Start(Socket);
  await settle();
  for (let i = 0; i < 5; i++) Children[0].stdout.emit('data', Buffer.alloc(1024 * 1024));
  await settle();
  assert.match(Outcome.message, /too much/);
  assert.equal(Children[0].Killed, 'SIGKILL');
});
