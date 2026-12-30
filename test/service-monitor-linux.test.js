const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks } = require('./test-helpers');

// systemd: what systemctl really prints (Ubuntu 26.04 with systemd 259, and
// CentOS 7 with systemd 219), without its --output=json, which the older ones lack.

const DIST = path.join(__dirname, '..', 'dist', 'Modules', 'ServiceMonitor');

const UNITS = `
apport.service                                 loaded    active       exited       automatic crash report generation
auditd.service                                 not-found inactive     dead         auditd.service
removed.service                                not-found active       running      removed.service
cron.service                                   loaded    active       running      Regular background program processing daemon
getty@tty1.service                             loaded    active       running      Getty on tty1
showplayer.service                             loaded    activating   auto-restart Show Player
slowstart.service                              loaded    activating   start        Takes its time
tidy.service                                   loaded    activating   auto-restart Runs again and again
broken.service                                 loaded    failed       failed       Broken
bluetooth.service                              masked    inactive     dead         bluetooth.service
run-u12.service                                loaded    active       running      /usr/bin/sleep 100
run-p77-i78.service                            loaded    active       running      /usr/bin/sleep 100
dbus-:1.2-org.example.Thing@0.service          loaded    active       running      dbus-:1.2-org.example.Thing@0.service
systemd-fsck@dev-disk-by\\x2dlabel-BOOT.service loaded    active       exited       File System Check on /dev/disk/by-label/BOOT
`;
const UNITS_219 = `
\u25cf network.service                                       loaded failed failed  LSB: Bring up/down networking
sshd.service                                          loaded active running OpenSSH server daemon
`;
const FILES = `
apport.service                               enabled         enabled
autovt@.service                              alias           -
bluetooth.service                            masked          enabled
broken.service                               disabled        enabled
chrony-wait.service                          disabled        enabled
cron.service                                 enabled         enabled
getty@.service                               enabled         enabled
showplayer.service                           enabled-runtime enabled
slowstart.service                            static          -
sudo.service                                 masked          enabled
syslog.service                               alias           -
systemd-fsck@.service                        static          -
`;
const DETAILS = `MainPID=1154
ExecMainCode=0
ExecMainStatus=0
Id=cron.service

MainPID=0
ExecMainCode=1
ExecMainStatus=3
Id=showplayer.service

Id=tidy.service
MainPID=0
ExecMainCode=1
ExecMainStatus=0

Id=broken.service
MainPID=0
ExecMainCode=2
ExecMainStatus=9
`;

/** The collector on a scripted systemctl. `answer(args)` gives text, or null to fail. */
function load(answer) {
  const Calls = [];
  const Home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-units-'));
  const Before = { ...process.env };
  process.env.XDG_CONFIG_HOME = Home;
  process.env.XDG_RUNTIME_DIR = path.join(Home, 'run');
  const Linux = loadWithMocks(path.join(DIST, 'linux.js'), {
    './shared': {
      ...require(path.join(DIST, 'shared.js')),
      RunCommand: async (File, Args) => {
        assert.equal(File, 'systemctl');
        const User = Args[0] === '--user';
        const Rest = User ? Args.slice(1) : Args;
        const Names = Rest.includes('--') ? Rest.slice(Rest.indexOf('--') + 1) : [];
        Calls.push([User ? 'user' : 'system', Rest[0], ...Names]);
        const Text = answer(User ? 'user' : 'system', Rest[0]);
        return Text === null ? [new Error('systemctl failed (1)'), null] : [null, Text];
      },
    },
  });
  for (const Name of ['XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR']) {
    if (Before[Name] === undefined) delete process.env[Name];
    else process.env[Name] = Before[Name];
  }
  const Units = path.join(Home, 'systemd', 'user');
  const RuntimeUnits = path.join(Home, 'run', 'systemd', 'user');
  for (const Folder of [Units, RuntimeUnits]) fs.mkdirSync(Folder, { recursive: true });
  const Done = () => fs.rmSync(Home, { recursive: true, force: true });
  return { ...Linux, Calls, Units, RuntimeUnits, Done };
}

const system = (Texts) => (Scope, Verb) => (Scope === 'user' ? null : Texts[Verb]);
const TEXTS = { 'list-units': UNITS, 'list-unit-files': FILES, show: DETAILS };

test('units become services', async (t) => {
  const { Collector, Done } = load(system(TEXTS));
  t.after(Done);
  const [Failed, Reading] = await Collector.Collect();
  assert.equal(Failed, null);
  assert.equal(Reading.Hidden, false);
  const Found = Object.fromEntries(
    Reading.Services.map((Entry) => [Entry.Name, [Entry.State, Entry.Startup, Entry.ExitCode]])
  );
  assert.deepEqual(Found, {
    'apport.service': ['running', 'automatic', null],
    'removed.service': ['running', null, null],
    'cron.service': ['running', 'automatic', null],
    'getty@tty1.service': ['running', 'automatic', null],
    // Crashed, and waiting for its next try.
    'showplayer.service': ['failed', 'automatic', 3],
    'slowstart.service': ['starting', 'manual', null],
    'tidy.service': ['starting', null, 0],
    'broken.service': ['failed', 'manual', 137],
    'bluetooth.service': ['stopped', 'disabled', null],
    'systemd-fsck@dev-disk-by\\x2dlabel-BOOT.service': ['running', 'manual', null],
    'chrony-wait.service': ['stopped', 'manual', null],
    'sudo.service': ['stopped', 'disabled', null],
  });
  const Cron = Reading.Services.find((Entry) => Entry.Name === 'cron.service');
  assert.deepEqual(Cron, {
    Name: 'cron.service',
    Scope: 'system',
    DisplayName: 'Regular background program processing daemon',
    State: 'running',
    Startup: 'automatic',
    Pid: 1154,
    ExitCode: null,
  });
  assert.ok(Reading.Services.every((Entry) => Entry.Scope === 'system'));
});

test('an older systemd puts a mark in front of a failed unit', () => {
  const { ParseUnits, Done } = load(() => null);
  Done();
  assert.deepEqual(
    ParseUnits(UNITS_219).map((Row) => [Row.Name, Row.Active, Row.Description]),
    [
      ['network.service', 'failed', 'LSB: Bring up/down networking'],
      ['sshd.service', 'active', 'OpenSSH server daemon'],
    ]
  );
});

test('a poll with nothing new is one command; a change asks after that unit only', async (t) => {
  const Texts = { ...TEXTS };
  const { Collector, Calls, Done } = load(system(Texts));
  t.after(Done);
  await Collector.Collect();
  assert.deepEqual(
    Calls.filter(([Scope]) => Scope === 'system').map((Call) => Call.at(-1)),
    ['list-units', 'list-unit-files', '*.service']
  );
  Calls.length = 0;
  await Collector.Collect();
  assert.deepEqual(
    Calls,
    [['system', 'list-units']],
    'and no systemd of its own is not asked again'
  );

  Calls.length = 0;
  Texts['list-units'] = UNITS.replace(
    /cron\.service +loaded +active +running/,
    'cron.service loaded failed failed'
  );
  Texts.show = 'Id=cron.service\nMainPID=0\nExecMainCode=1\nExecMainStatus=2\n';
  const [, Reading] = await Collector.Collect();
  assert.deepEqual(Calls.at(-1), ['system', 'show', 'cron.service']);
  const Cron = Reading.Services.find((Entry) => Entry.Name === 'cron.service');
  assert.deepEqual([Cron.State, Cron.ExitCode, Cron.Pid], ['failed', 2, null]);
});

test('a unit that was restarted is looked at again, though it runs as before', async (t) => {
  const { Collector, Calls, Done } = load(system(TEXTS));
  t.after(Done);
  await Collector.Collect();
  Calls.length = 0;
  const Said = { Code: 1, Output: '', Errors: 'no' };
  await Collector.Control({ Name: 'cron.service', Scope: 'system' }, 'restart', async () => Said);
  Calls.length = 0;
  await Collector.Collect();
  assert.deepEqual(Calls.at(-1), ['system', 'show', 'cron.service']);
});

test("the account's own units, when it has a systemd, and when that stops answering", async (t) => {
  let Up = true;
  const { Collector, Calls, Units, RuntimeUnits, Done } = load((Scope, Verb) => {
    if (Scope === 'system') return TEXTS[Verb];
    if (!Up) return null;
    return {
      'list-units': 'agent.service loaded active running My Agent\n',
      'list-unit-files': 'agent.service enabled enabled\n',
      show: 'Id=agent.service\nMainPID=50\nExecMainCode=0\nExecMainStatus=0\n',
    }[Verb];
  });
  t.after(Done);
  const own = async () =>
    (await Collector.Collect())[1].Services.filter((Entry) => Entry.Scope === 'user').map(
      (Entry) => [Entry.Name, Entry.State, Entry.Pid]
    );
  assert.deepEqual(await own(), [['agent.service', 'running', 50]]);

  // A unit that is installed or enabled is noticed by its folder.
  for (const Folder of [Units, RuntimeUnits]) {
    Calls.length = 0;
    fs.writeFileSync(path.join(Folder, 'new.service'), '');
    // Within the same tick of the clock the folder would still have its old time.
    const Later = new Date(Date.now() + 2000);
    fs.utimesSync(Folder, Later, Later);
    await own();
    assert.ok(Calls.some(([Scope, Verb]) => Scope === 'user' && Verb === 'list-unit-files'));
    assert.ok(!Calls.some(([Scope, Verb]) => Scope === 'system' && Verb === 'list-unit-files'));
  }

  Up = false;
  assert.deepEqual(await own(), [['agent.service', 'unknown', null]], 'not gone, not known');
  Up = true;
  assert.deepEqual(await own(), [['agent.service', 'running', 50]]);
});

test('a systemctl that fails is an error', async (t) => {
  for (const Verb of ['list-units', 'list-unit-files']) {
    const { Collector, Done } = load(system({ ...TEXTS, [Verb]: null }));
    t.after(Done);
    const [Failed, Reading] = await Collector.Collect();
    assert.match(Failed.message, /systemctl failed/, Verb);
    assert.equal(Reading, null);
  }
});
