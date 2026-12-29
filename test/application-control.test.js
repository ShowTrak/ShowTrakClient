const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks, createSilentLogger, createNoElevation } = require('./test-helpers');

// Start, stop, force stop and restart of an application as the server asks for
// it: what is refused, whose rights are used, and that every answer was looked at.
// The platform is scripted here; application-control-platforms has the real ones.

const DIST = path.join(__dirname, '..', 'dist', 'Modules', 'ProcessMonitor');
const PROGRAM = { Path: '/opt/qlab' };

const settle = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

/** The real monitor on a machine of its own, whose applications a test opens and closes. */
function load(
  t,
  { elevation = {}, home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-app-')) } = {}
) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const Machine = { Running: [], Asked: [], ReadError: null, Alive: new Set(), home };
  const Controls = {
    WhyNotStopped: async (Name) => (Name === 'Desktop' ? 'Desktop always runs' : null),
    WhyNotOpened: (Source) => (Source.Path === '/gone' ? 'it is no longer installed' : null),
    async Close(Name, Run) {
      Machine.Asked.push(['close', Name, !!Run]);
      return (await Machine.OnClose?.(Name)) ?? { Failure: null, Pids: [] };
    },
    async End(Name, Run) {
      Machine.Asked.push(['end', Name, !!Run]);
      return (await Machine.OnEnd?.(Name)) ?? { Failure: null, Pids: [] };
    },
    async Open(Source, Rights) {
      Machine.Asked.push(['open', Source.Path]);
      return (await Machine.OnOpen?.(Source, Rights)) ?? { Failure: null, Pid: 77 };
    },
  };
  const Kill = process.kill;
  process.kill = (Pid) => {
    if (!Machine.Alive.has(Pid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  };
  t.after(() => (process.kill = Kill));
  const { Manager } = loadWithMocks(path.join(DIST, 'index.js'), {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../Broadcast': { Manager: { emit() {}, on() {} } },
    '../AppData': { Manager: { Initialize() {}, GetProfileDirectory: () => home } },
    '../Elevation': createNoElevation(elevation),
    '../ServerCapabilities': { Manager: { SupportsDeltas: () => true } },
    './linux-control': { Controls },
    './macos-control': { Controls },
    './windows-control': { Controls },
    './samplers': {
      disposeSamplers() {},
      collectRunningApplications: async () =>
        Machine.ReadError
          ? [Machine.ReadError, null]
          : [
              null,
              {
                Processes: Machine.Running.map((One) => ({ Source: PROGRAM, ...One })),
                Capabilities: { Responding: true, Foreground: false },
              },
            ],
    },
  });
  Object.assign(Machine, {
    Manager,
    quit: (Name) => {
      Machine.Running = Machine.Running.filter((One) => One.Name !== Name);
    },
    /** Ask, and let the clock run until there is an answer. Answers it and how long that took. */
    async control(Name, Action, Encrypted = true) {
      const Began = Date.now();
      let Result = null;
      void Manager.Control({ Name, Action }, Encrypted).then((Answer) => (Result = Answer));
      await settle();
      while (!Result) {
        assert.ok(Date.now() - Began <= 25_000, 'an answer is due within 25 seconds');
        t.mock.timers.tick(100);
        await settle();
      }
      return { ...Result, Took: Date.now() - Began };
    },
  });
  return Machine;
}

test('stop asks every instance once, and succeeds when the application has left the list', async (t) => {
  const M = load(t);
  M.Running = [{ Name: 'QLab' }, { Name: 'QLab' }, { Name: 'Other' }];
  M.OnClose = () => void setTimeout(() => M.quit('QLab'), 3000);
  const { Took, ...Result } = await M.control('qlab', 'stop');
  assert.deepEqual(Result, { Success: true, Error: null });
  assert.ok(Took >= 3000 && Took < 4500, `${Took}`);
  assert.deepEqual(M.Asked, [['close', 'QLab', false]], 'by the name in the list, never forced');
});

test('an application that has not closed in ten seconds is still running, and is left alone', async (t) => {
  const M = load(t);
  M.Running = [{ Name: 'QLab', Responding: true }];
  const { Took, ...Result } = await M.control('QLab', 'stop');
  assert.deepEqual(Result, {
    Success: false,
    Error: 'QLab did not stop. It may be asking about unsaved work.',
    StillRunning: true,
  });
  assert.ok(Took >= 10_000 && Took < 11_500, `${Took}`);
  M.Running = [{ Name: 'QLab', Responding: false }];
  const Hung = await M.control('QLab', 'restart');
  assert.equal(Hung.Error, 'QLab did not stop. It is not responding.');
  assert.equal(Hung.StillRunning, true);
  assert.deepEqual(
    M.Asked.map(([What]) => What),
    ['close', 'close'],
    'nothing else happens'
  );
});

test('force stop ends it, and says why when that does not work', async (t) => {
  const M = load(t);
  M.Running = [{ Name: 'QLab' }];
  M.OnEnd = () => void M.quit('QLab');
  assert.equal((await M.control('QLab', 'force-stop')).Success, true);
  M.Running = [{ Name: 'QLab' }];
  M.OnEnd = () => ({ Failure: 'access was refused', Pids: [] });
  const Refused = await M.control('QLab', 'force-stop');
  assert.equal(Refused.Error, 'QLab could not be force stopped: access was refused');
  M.OnEnd = null;
  const Back = await M.control('QLab', 'force-stop');
  assert.match(Back.Error, /still running, or was started again right away/);
  assert.equal(Back.StillRunning, undefined, 'it was not asked to close');
});

test('start opens what was seen running, and only that, and waits until it is there to stay', async (t) => {
  const M = load(t);
  const Unknown = await M.control('QLab', 'start');
  assert.equal(
    Unknown.Error,
    "ShowTrak has not seen QLab running on this machine yet, so it doesn't know what to open. Open it there once."
  );
  assert.deepEqual(M.Asked, []);

  M.Running = [{ Name: 'QLab' }];
  assert.equal((await M.control('QLab', 'start')).Success, true, 'it runs already');
  assert.deepEqual(M.Asked, []);

  M.Running = [];
  M.OnOpen = () => void setTimeout(() => M.Running.push({ Name: 'QLab' }), 4000);
  const Started = await M.control('QLAB', 'start');
  assert.equal(Started.Success, true);
  assert.ok(Started.Took >= 5000 && Started.Took < 6500, `${Started.Took}`);
  assert.deepEqual(M.Asked, [['open', '/opt/qlab']]);
});

test('start says what became of one that does not appear, or does not stay', async (t) => {
  const M = load(t);
  M.Running = [{ Name: 'QLab' }];
  await M.control('QLab', 'start');
  M.Running = [];
  assert.match((await M.control('QLab', 'start')).Error, /did not stay open$/);
  M.Alive.add(77);
  assert.match((await M.control('QLab', 'start')).Error, /has not appeared yet/);
  M.OnOpen = () => {
    M.Running = [{ Name: 'QLab' }];
    setTimeout(() => M.quit('QLab'), 500);
  };
  assert.equal((await M.control('QLab', 'start')).Error, 'QLab closed again right away');
  M.OnOpen = () => ({ Failure: 'access was refused', Pid: null });
  assert.equal(
    (await M.control('QLab', 'start')).Error,
    'QLab could not be started: access was refused'
  );
});

test('restart waits for the process to go, opens one, and closes nothing it cannot open again', async (t) => {
  const M = load(t);
  M.Running = [{ Name: 'QLab' }, { Name: 'QLab' }];
  M.OnClose = () => {
    M.quit('QLab');
    M.Alive.add(5);
    setTimeout(() => M.Alive.delete(5), 2000);
    return { Failure: null, Pids: [4, 5] };
  };
  let OpenedAt = 0;
  M.OnOpen = () => {
    OpenedAt = Date.now();
    M.Running = [{ Name: 'QLab' }];
  };
  const Began = Date.now();
  assert.equal((await M.control('QLab', 'restart')).Success, true);
  assert.ok(OpenedAt - Began >= 2000, 'its window was gone before it was');
  assert.deepEqual(M.Asked, [
    ['close', 'QLab', false],
    ['open', '/opt/qlab'],
  ]);

  M.Asked.length = 0;
  M.Running = [{ Name: 'Gone', Source: { Path: '/gone' } }];
  const Gone = await M.control('Gone', 'restart');
  assert.equal(Gone.Error, 'Gone cannot be started: it is no longer installed');
  M.Running = [{ Name: 'Strange', Source: undefined }];
  assert.match((await M.control('Strange', 'restart')).Error, /has not seen Strange/);
  assert.deepEqual(M.Asked, [], 'still open');
});

test('what is part of the desktop, not in the list or not a request is refused', async (t) => {
  const M = load(t);
  M.Running = [{ Name: 'Desktop' }, { Name: 'explorer' }];
  assert.equal((await M.control('Desktop', 'stop')).Error, 'Desktop always runs');
  assert.equal((await M.control('Desktop', 'force-stop')).Error, 'Desktop always runs');
  assert.equal((await M.control('Nothing', 'stop')).Error, 'Nothing is not running on this client');
  assert.match((await M.control('explorer', 'stop')).Error, /not running/, 'never in the list');
  assert.match((await M.control('explorer', 'start')).Error, /has not seen/, 'nor remembered');
  for (const Request of [
    null,
    'QLab',
    {},
    { Name: '', Action: 'stop' },
    { Name: 'QLab', Action: 'kill' },
    { Name: 'QLab', Action: 'toString' },
    { Name: 7, Action: 'stop' },
    { Name: 'x'.repeat(600), Action: 'stop' },
  ]) {
    const Result = await M.Manager.Control(Request, true);
    assert.deepEqual(Result, { Success: false, Error: 'Invalid application request' });
  }
  M.ReadError = new Error('no list');
  assert.match((await M.control('QLab', 'stop')).Error, /cannot be read right now/);
  assert.deepEqual(M.Asked, []);
});

test('one that closed while the server was asking counts as stopped', async (t) => {
  const M = load(t);
  M.Running = [{ Name: 'QLab' }];
  await M.control('QLab', 'start');
  M.Running = [];
  assert.equal((await M.control('QLab', 'stop')).Success, true);
  assert.deepEqual(M.Asked, []);
});

test('one thing at a time for each application, and again once it is done', async (t) => {
  const M = load(t);
  M.Running = [{ Name: 'QLab' }, { Name: 'Other' }];
  const First = M.control('QLab', 'stop');
  await settle();
  const Second = await M.Manager.Control({ Name: 'qlab', Action: 'force-stop' }, true);
  assert.match(Second.Error, /already being started or stopped/);
  assert.equal((await First).StillRunning, true);
  M.OnEnd = () => void M.quit('QLab');
  assert.equal((await M.control('QLab', 'force-stop')).Success, true);
});

test('administrator rights only for an application that has them, by the rule scripts have', async (t) => {
  const Helper = {
    Availability: (Encrypted) =>
      Encrypted
        ? { Available: true, Reason: null, Mode: 'helper' }
        : { Available: false, Reason: 'unencrypted', Mode: null },
  };
  const M = load(t, { elevation: Helper });
  M.OnClose = (Name) => void M.quit(Name);
  M.Running = [{ Name: 'Plain' }, { Name: 'QLab' }, { Name: 'QLab', Administrator: true }];
  assert.equal((await M.control('Plain', 'stop', false)).Success, true);
  assert.match((await M.control('QLab', 'stop', false)).Error, /only used over an encrypted/);
  assert.equal((await M.control('QLab', 'stop')).Success, true);
  assert.deepEqual(M.Asked, [
    ['close', 'Plain', false],
    ['close', 'QLab', true],
  ]);
});

test('without the helper an application that needs it is refused, and nothing is touched', async (t) => {
  const M = load(t);
  M.Running = [{ Name: 'QLab', Administrator: true }];
  for (const Action of ['stop', 'force-stop', 'restart']) {
    assert.match((await M.control('QLab', Action)).Error, /^This needs administrator rights/);
  }
  assert.deepEqual(M.Asked, []);
  // Not running, it is the program that says so.
  M.Running = [];
  M.OnOpen = (_Source, Rights) => ({ Failure: Rights(), Pid: null });
  assert.match((await M.control('QLab', 'start')).Error, /^This needs administrator rights/);
});

test('an answer that takes too long says so, and the work carries on', async (t) => {
  const M = load(t);
  M.Running = [{ Name: 'QLab' }];
  let Finish;
  M.OnEnd = () => new Promise((resolve) => (Finish = resolve));
  const Late = await M.control('QLab', 'force-stop');
  assert.match(Late.Error, /taking longer than usual/);
  assert.ok(Late.Took >= 25_000 - 100);
  assert.match((await M.control('QLab', 'stop')).Error, /already being/);
  M.quit('QLab');
  Finish({ Failure: null, Pids: [] });
  await settle();
  M.Running = [{ Name: 'QLab' }];
  assert.equal((await M.control('QLab', 'start')).Success, true, 'free again');
});

test('the new state is reported before the answer, with who runs as administrator', async (t) => {
  const M = load(t);
  const Events = [];
  M.Running = [{ Name: 'QLab', Administrator: true }, { Name: 'Other' }];
  await M.Manager.Start({ connected: true, emit: (...Args) => Events.push(Args) });
  t.after(() => M.Manager.Stop());
  assert.equal(Events[0][0], 'RunningApplications');
  assert.equal(Events[0][1].Capabilities.Control, true);
  assert.deepEqual(
    Events[0][1].Items.map((Item) => [Item.Name, Item.Administrator]),
    [
      ['Other', undefined],
      ['QLab', true],
    ]
  );
  M.OnEnd = (Name) => void M.quit(Name);
  await M.control('Other', 'force-stop');
  const Delta = Events.at(-1);
  assert.equal(Delta[0], 'ApplicationDelta');
  assert.deepEqual(Delta[1].Stopped, ['other']);
});

test('what to open is remembered across restarts of the client, without arguments', async (t) => {
  const M = load(t);
  M.Running = [{ Name: 'QLab', Source: { Path: '/opt/qlab', AppId: 'a!b' } }];
  await M.Manager.Start({ connected: true, emit() {} });
  await M.Manager.Stop();
  const File = path.join(M.home, 'KnownApplications.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(File, 'utf8')), [
    { Name: 'QLab', Path: '/opt/qlab', AppId: 'a!b' },
  ]);
  const Again = loadWithMocks(path.join(DIST, 'known.js'), {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../AppData': { Manager: { Initialize() {}, GetProfileDirectory: () => M.home } },
  });
  assert.deepEqual(Again.Recall('QLAB'), { Name: 'QLab', Path: '/opt/qlab', AppId: 'a!b' });
});
