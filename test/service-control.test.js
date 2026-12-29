const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { loadWithMocks, createSilentLogger, createNoElevation } = require('./test-helpers');

// Start, stop and restart as the server asks for it: what is refused, whose
// rights are used, and that every request is answered. The platform is a scripted
// collector here; service-control-platforms tests the real ones.

const DIST = path.join(__dirname, '..', 'dist', 'Modules', 'ServiceMonitor');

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

const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

/** An administrator helper whose processes a test drives by hand. */
function helper() {
  const Children = [];
  return {
    Children,
    elevation: {
      Mode: () => 'helper',
      Availability: (Encrypted) =>
        Encrypted
          ? { Available: true, Reason: null, Mode: 'helper' }
          : { Available: false, Reason: 'unencrypted', Mode: null },
      SpawnPipe: (Request) => {
        const Child = new EventEmitter();
        Object.assign(Child, {
          Request,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          kill: () => assert.fail('an action is never cut short'),
        });
        Children.push(Child);
        return Child;
      },
    },
  };
}

function as(t, Platform) {
  const Own = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...Own, value: Platform });
  t.after(() => Object.defineProperty(process, 'platform', Own));
}

/** The monitor, started, with a list of services and a scripted way to change them. */
async function load(t, { elevation = {}, platform = 'linux', ...More } = {}) {
  as(t, platform);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const State = {
    Services: [
      service('Cron'),
      service('own', { Scope: 'user' }),
      service('off', { Startup: 'disabled' }),
      service('apple', { BuiltIn: true }),
    ],
    Hidden: false,
    Control: async () => null,
    ReadAsAdministrator: async () => null,
    ...More,
  };
  const Asked = [];
  const Collector = {
    Backend: 'scripted',
    IsSupported: async () => true,
    Collect: async () => [
      null,
      {
        Services: State.Services,
        Hidden: State.Hidden,
        AdministratorEveryMs: State.Hidden ? 30_000 : null,
      },
    ],
    ReadAsAdministrator: (Run) => State.ReadAsAdministrator(Run),
    ForgetAdministrator() {},
    Control: (Service, Action, Run) => {
      Asked.push([Service.Name, Action]);
      return State.Control(Service, Action, Run);
    },
  };
  const Logged = [];
  const Logger = createSilentLogger(
    Object.fromEntries(
      ['log', 'warn', 'success'].map((Level) => [Level, (Text) => Logged.push(`${Level}: ${Text}`)])
    )
  );
  const Mocks = {
    '../Logger': { CreateLogger: () => Logger },
    '../Broadcast': { Manager: { on() {} } },
    '../Elevation': createNoElevation(elevation),
    './linux': { Collector },
    './macos': { Collector },
    './windows': { Collector },
  };
  const { Manager } = loadWithMocks(path.join(DIST, 'index.js'), Mocks);
  t.after(() => Manager.Stop());
  const Sent = [];
  const Socket = { connected: true, emit: (Event, Payload) => Sent.push([Event, Payload]) };
  const control = (Name, Action, Scope = 'system', Encrypted = true) =>
    Manager.Control({ Name, Scope, Action }, Encrypted);
  const begin = () => Manager.Start(Socket);
  if (!More.NotStarted) await begin();
  return { Manager, State, Asked, Logged, sent: () => Sent.splice(0), control, begin };
}

const OK = { Success: true, Error: null };

test('what is not a request for a service in the list is refused', async (t) => {
  const { elevation } = helper();
  const { Manager, Asked, control } = await load(t, { elevation });
  const Malformed = [
    undefined,
    null,
    'stop',
    {},
    { Name: 'Cron', Scope: 'system' },
    { Name: 'Cron', Scope: 'system', Action: 'delete' },
    { Name: 'Cron', Scope: 'machine', Action: 'stop' },
    { Name: ['Cron'], Scope: 'system', Action: 'stop' },
    { Name: '', Scope: 'system', Action: 'stop' },
  ];
  for (const Request of Malformed) {
    const Answer = await Manager.Control(Request, true);
    assert.deepEqual(Answer, { Success: false, Error: 'Invalid service request' });
  }
  const why = async (...Args) => (await control(...Args)).Error;
  assert.match(await why('cron; reboot', 'stop'), /no longer on this client/);
  assert.match(await why('Cron', 'stop', 'user'), /no longer on this client/);
  assert.match(await why('apple', 'stop'), /macOS itself/);
  assert.match(await why('off', 'start'), /disabled .* cannot be started/);
  assert.match(await why('off', 'restart'), /disabled .* cannot be restarted/);
  assert.deepEqual(Asked, []);
  // One that is disabled can be running, and stopped.
  assert.deepEqual(await control('off', 'stop'), OK);
  // By the name in the list, whatever the request's spelling.
  assert.deepEqual(await control('CRON', 'stop'), OK);
  assert.deepEqual(Asked, [
    ['off', 'stop'],
    ['Cron', 'stop'],
  ]);
});

test('without a list there is nothing to choose from', async (t) => {
  const { control, begin, Manager } = await load(t, {
    elevation: helper().elevation,
    NotStarted: true,
  });
  assert.match((await control('own', 'stop', 'user')).Error, /not known right now/);
  await begin();
  assert.deepEqual(await control('own', 'stop', 'user'), OK);
  // After a short drop the server still shows the list, before it is read again.
  Manager.Stop();
  assert.deepEqual(await control('own', 'stop', 'user'), OK);
});

test('administrator rights are needed as for a script, and nobody is asked for them', async (t) => {
  const cases = [
    ['linux', 'unencrypted', /encrypted connection/],
    ['linux', 'not-installed', /not installed/],
    ['darwin', 'start-failed', /does not start/],
    ['win32', 'unsupported', /cannot get/],
  ];
  for (const [platform, Reason, Expected] of cases) {
    await t.test(`${Reason} on ${platform}`, async (t) => {
      const elevation = { Availability: () => ({ Available: false, Reason, Mode: null }) };
      const { control, Asked } = await load(t, { elevation, platform });
      assert.match((await control('Cron', 'stop')).Error, Expected);
      assert.deepEqual(Asked, []);
      // The account's own needs none, except on Windows.
      const Own = await control('own', 'stop', 'user', false);
      if (platform === 'win32') assert.match(Own.Error, Expected);
      else assert.deepEqual(Own, OK);
    });
  }
});

test('the helper is asked on an encrypted connection, and what it said is answered', async (t) => {
  const { Children, elevation } = helper();
  let Said = null;
  const { control, Logged } = await load(t, {
    elevation,
    Control: async (Service, Action, Run) => {
      Said = await Run('systemctl', [Action, '--', Service.Name]);
      return Said.Code ? 'It could not be stopped: reason' : null;
    },
  });
  assert.match((await control('Cron', 'stop', 'system', false)).Error, /encrypted/);
  assert.equal(Children.length, 0);

  const Answer = control('Cron', 'stop');
  await settle();
  assert.deepEqual(Children[0].Request, {
    File: 'systemctl',
    Args: ['stop', '--', 'Cron'],
    Cwd: null,
    Env: { LC_ALL: 'C' },
  });
  Children[0].stdout.emit('data', Buffer.from('out'));
  Children[0].stderr.emit('data', Buffer.from('err'));
  Children[0].emit('close', 4);
  assert.deepEqual(await Answer, { Success: false, Error: 'It could not be stopped: reason' });
  assert.deepEqual(Said, { Code: 4, Output: 'out', Errors: 'err' });
  assert.deepEqual(Logged.slice(-2), [
    'log: The server asked for a stop of service "Cron"',
    'warn: The stop of service "Cron" failed: It could not be stopped: reason',
  ]);

  const Lost = control('Cron', 'stop');
  await settle();
  Children[1].emit('error', new Error('The administrator helper stopped'));
  assert.deepEqual(await Lost, { Success: false, Error: 'The administrator helper stopped' });
});

test('a client that is an administrator itself, and the own services, use no helper', async (t) => {
  const Native = { Available: true, Reason: null, Mode: 'native' };
  const { control } = await load(t, {
    elevation: { Availability: () => Native, SpawnPipe: () => assert.fail('no helper') },
    Control: async (_Service, _Action, Run) => {
      const Said = await Run(process.execPath, ['-e', 'console.log("hi"); process.exit(3)']);
      return JSON.stringify(Said);
    },
  });
  const Expected = { Code: 3, Output: 'hi\n', Errors: '' };
  for (const [Name, Scope] of [
    ['Cron', 'system'],
    ['own', 'user'],
  ]) {
    assert.deepEqual(JSON.parse((await control(Name, 'stop', Scope)).Error), Expected);
  }
});

test('one thing at a time for each service', async (t) => {
  const Waiting = [];
  const { control, Asked } = await load(t, {
    elevation: helper().elevation,
    Control: () => new Promise((resolve) => Waiting.push(resolve)),
  });
  const First = control('Cron', 'restart');
  assert.match((await control('cron', 'stop')).Error, /already being/);
  const Other = control('off', 'stop');
  Waiting.forEach((Done) => Done(null));
  assert.deepEqual([await First, await Other], [OK, OK]);
  assert.equal(Asked.length, 2);
  const Again = control('Cron', 'stop');
  Waiting.at(-1)('No');
  assert.equal((await Again).Error, 'No');
});

test('after a minute the server is told that it takes longer, and it carries on', async (t) => {
  let Finish = null;
  const { control, Logged, sent, State } = await load(t, {
    elevation: helper().elevation,
    Control: () => new Promise((resolve) => (Finish = resolve)),
  });
  const Answer = control('Cron', 'stop');
  t.mock.timers.tick(59_999);
  await settle();
  t.mock.timers.tick(1);
  assert.match((await Answer).Error, /taking longer/);
  assert.match((await control('Cron', 'start')).Error, /already being/, 'it is still going on');
  sent();
  State.Services = [service('Cron', { State: 'stopped', Pid: null })];
  Finish(null);
  await settle();
  assert.equal(sent()[0][1].Changed[0].State, 'stopped');
  assert.equal(Logged.at(-1), 'success: The stop of service "Cron" is done');
});

test('the new state has been reported when the answer goes out', async (t) => {
  const { control, State, sent } = await load(t, {
    elevation: helper().elevation,
    Control: async () => {
      State.Services = [service('Cron', { Pid: 200 })];
      return null;
    },
  });
  sent();
  assert.deepEqual(await control('Cron', 'restart'), OK);
  const [[Event, Delta]] = sent();
  assert.equal(Event, 'ServiceDelta');
  // As before in everything that counts as a change, but it is another process.
  assert.deepEqual(Delta.Changed, [service('Cron', { Pid: 200 })]);
});

test('a hidden service is read as administrator again right away', async (t) => {
  let Reads = 0;
  const { control, State, sent } = await load(t, {
    elevation: helper().elevation,
    Hidden: true,
    ReadAsAdministrator: async () => {
      Reads += 1;
      if (Reads > 1) State.Services = [service('Cron', { State: 'stopped' })];
      return null;
    },
  });
  await settle();
  assert.equal(Reads, 1);
  sent();
  await control('Cron', 'stop');
  await settle();
  assert.equal(Reads, 2);
  assert.equal(sent().at(-1)[1].Changed[0].State, 'stopped');
  await settle();
  assert.equal(Reads, 2);
});
