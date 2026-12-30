const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

// Starting and stopping a systemd unit, a launchd job and a Windows service: the
// commands that are run, and what is made of the outcome. systemd's and Windows'
// answers are as recorded (systemd 259, Windows 10); launchd's follow its man
// page and `launchctl error`.

const DIST = path.join(__dirname, '..', 'dist', 'Modules', 'ServiceMonitor');
const NO_WAIT = { Wait: async () => {} };
const REAL_SHARED = require(path.join(DIST, 'shared.js'));
const said = (Code, Errors = '', Output = '') => ({ Code, Output, Errors });

// --- systemd -------------------------------------------------------------------

const unit = (More = {}) =>
  Object.entries({
    LoadState: 'loaded',
    ActiveState: 'active',
    SubState: 'running',
    Result: 'success',
    ExecMainCode: 0,
    ExecMainStatus: 0,
    NRestarts: 0,
    ...More,
  })
    .map(([Name, Value]) => `${Name}=${Value}`)
    .join('\n') + '\n';

/** `Looks`: what `systemctl show` answers, one after the other, the last one for good. */
function systemd(Looks, Answer = said(0), Groups = '0::/user.slice/other.scope\n') {
  const Shown = [];
  const { ControlUnit } = loadWithMocks(path.join(DIST, 'linux-control.js'), {
    'node:fs': { promises: { readFile: async () => Groups } },
    '../Utils': NO_WAIT,
    './shared': {
      ...REAL_SHARED,
      RunCommand: async (File, Args) => {
        Shown.push([File, ...Args]);
        const Text = Looks.length > 1 ? Looks.shift() : Looks[0];
        return Text === null ? [new Error('failed'), null] : [null, Text];
      },
    },
  });
  const Ran = [];
  const control = (Action, Scope = 'system') =>
    ControlUnit({ Name: '-x.service', Scope }, Action, async (File, Args) => {
      Ran.push([File, ...Args]);
      return Answer;
    });
  return { control, Ran, Shown };
}

test('the unit this client runs in is not stopped, and can be restarted', async () => {
  const Groups = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/-x.service\n';
  const Own = systemd([unit()], said(0), Groups);
  assert.match(await Own.control('stop'), /ShowTrak Client runs in it/);
  assert.equal(Own.Ran.length, 0);
  assert.equal(await Own.control('restart'), null);
});

test('systemctl is given the unit as an argument, in the right manager', async () => {
  const { control, Ran, Shown } = systemd([unit()]);
  assert.equal(await control('restart'), null);
  assert.equal(await control('start', 'user'), null);
  assert.deepEqual(Ran, [
    ['systemctl', '--no-ask-password', 'restart', '--', '-x.service'],
    ['systemctl', '--user', '--no-ask-password', 'start', '--', '-x.service'],
  ]);
  assert.deepEqual(Shown[0].slice(-2), ['--', '-x.service']);
  assert.equal(Shown.at(-1)[1], '--user');
});

test('a unit that does not stay up did not start, one that did its work did', async () => {
  const start = (...Looks) => systemd(Looks).control('start');
  const ended = (ExecMainCode, ExecMainStatus, More = {}) =>
    unit({ ActiveState: 'failed', Result: 'exit-code', ExecMainCode, ExecMainStatus, ...More });
  assert.match(await start(unit(), unit(), ended(1, 3)), /not stay running: .* exit code 3$/);
  assert.match(await start(ended(1, 203)), /program was not found/);
  assert.match(await start(ended(2, 9)), /ended by signal 9$/);
  assert.match(
    await start(ended(1, 4, { ActiveState: 'activating', SubState: 'auto-restart' })),
    /exit code 4$/
  );
  // Restarted within a moment: never seen down, but counted.
  assert.match(await start(unit(), unit({ NRestarts: 1 })), /keeps ending/);
  // It had been restarted before, and is fine now.
  assert.equal(await start(unit({ NRestarts: 5 })), null);
  const Done = { ActiveState: 'inactive', SubState: 'dead', ExecMainCode: 1 };
  assert.equal(await start(unit(Done)), null);
  assert.equal(await start(null), null, 'systemctl said that it worked');
});

test('why systemd would not do it, in a few words', async () => {
  const why = (Answer, More, Action = 'start') => systemd([unit(More)], Answer).control(Action);
  const Journal = 'Job for x.service failed. See "journalctl -xe" for details.\n';
  const Failed = { ActiveState: 'failed', Result: 'exit-code' };
  const cases = [
    [
      said(1, Journal),
      { ...Failed, ExecMainCode: 1, ExecMainStatus: 5 },
      'it ended with exit code 5',
    ],
    [said(1, Journal), { ...Failed, Result: 'timeout' }, 'it did not respond in time'],
    [
      said(1, Journal),
      { ...Failed, Result: 'resources' },
      'something it needs is missing, such as a file',
    ],
    [
      said(1, 'A dependency job for x.service failed.'),
      {},
      'a service it depends on did not start',
    ],
    [
      said(4, 'Operation refused, unit x.service may be requested by dependency only'),
      {},
      'only the system itself may do that',
    ],
    [said(4, 'Failed to start x.service: Access denied'), {}, 'access was refused'],
    [said(1, 'Unit x.service is masked.'), { LoadState: 'masked' }, 'it is disabled'],
    [said(5, 'Unit x.service not found.'), { LoadState: 'not-found' }, 'it is no longer installed'],
    [said(1, 'Something new'), {}, 'systemctl ended with code 1'],
  ];
  for (const [Answer, More, Expected] of cases) {
    assert.equal(await why(Answer, More), `It could not be started: ${Expected}`);
  }
  assert.match(await why(said(4, 'Access denied'), {}, 'stop'), /^It could not be stopped:/);
});

test('a unit is stopped unless something starts it again', async () => {
  const stop = (More) => systemd([unit(More)]).control('stop');
  assert.equal(await stop({ ActiveState: 'inactive' }), null);
  // Its program ended badly when told to, but it is not running.
  assert.equal(await stop({ ActiveState: 'failed' }), null);
  assert.match(await stop({}), /started it again/);
});

// --- launchd -------------------------------------------------------------------

/** launchd with one job: `Jobs` is what is loaded, and `on` what a command does to it. */
function launchd({ Loaded = null, File = '/Library/LaunchDaemons/x.plist', on = {} } = {}) {
  const { ControlJob } = loadWithMocks(path.join(DIST, 'macos-control.js'), {
    '../Utils': NO_WAIT,
  });
  const State = { Job: Loaded && { Label: 'x', Pid: null, ExitCode: null, ...Loaded }, Looks: 0 };
  const Ran = [];
  const control = (Action) =>
    ControlJob({
      Label: 'x',
      Domain: 'system',
      File,
      Action,
      Run: async (Args) => {
        Ran.push(Args.join(' '));
        return said((await on[Args[0]]?.(State)) ?? 0);
      },
      Look: async () => {
        State.Looks += 1;
        State.OnLook?.();
        return State.Job && { ...State.Job };
      },
    });
  return { control, Ran, State };
}
const runs = (Pid) => (State) => void (State.Job = { Label: 'x', Pid, ExitCode: null });

test('a job is stopped by taking it out of launchd', async () => {
  const Gone = launchd({ Loaded: { Pid: 5 }, on: { bootout: (State) => void (State.Job = null) } });
  assert.equal(await Gone.control('stop'), null);
  assert.deepEqual(Gone.Ran, ['bootout system/x']);
  assert.equal(await Gone.control('stop'), null, 'not loaded: there is nothing to stop');
  assert.equal(Gone.Ran.length, 1);

  // "In progress": it is gone a few looks later.
  const Slow = launchd({
    Loaded: { Pid: 5 },
    on: {
      bootout: (State) => {
        State.OnLook = () => State.Looks > 6 && (State.Job = null);
        return 36;
      },
    },
  });
  assert.equal(await Slow.control('stop'), null);
  assert.ok(Slow.State.Looks > 6);

  const Refused = launchd({ Loaded: { Pid: 5 }, on: { bootout: () => 150 } });
  assert.equal(await Refused.control('stop'), 'It could not be stopped: macOS protects it');
  const Stuck = launchd({ Loaded: { Pid: 5 } });
  assert.match(await Stuck.control('stop'), /did not respond in time/);
});

test('a job that could not be started again is not stopped', async () => {
  const { control, Ran } = launchd({ Loaded: { Pid: 5 }, File: null });
  assert.match(await control('stop'), /could not be started again/);
  assert.deepEqual(Ran, []);
});

test('a loaded job is kicked, one that is not is loaded first', async () => {
  const Loaded = launchd({ Loaded: {}, on: { kickstart: runs(7) } });
  assert.equal(await Loaded.control('start'), null);
  assert.equal(await Loaded.control('start'), null, 'running already');
  assert.deepEqual(Loaded.Ran, ['kickstart system/x']);

  const Again = launchd({ Loaded: { Pid: 5 }, on: { kickstart: runs(7) } });
  assert.equal(await Again.control('restart'), null);
  assert.deepEqual(Again.Ran, ['kickstart -k system/x']);

  const Boot = 'bootstrap system /Library/LaunchDaemons/x.plist';
  const Manual = launchd({ on: { bootstrap: runs(null), kickstart: runs(7) } });
  assert.equal(await Manual.control('start'), null);
  assert.deepEqual(Manual.Ran, [Boot, 'kickstart system/x']);
  // Loading it was enough, whether it still runs or has done its work.
  for (const Job of [
    { Pid: 7, ExitCode: null },
    { Pid: null, ExitCode: 0 },
  ]) {
    const Self = launchd({ on: { bootstrap: (State) => void (State.Job = Job) } });
    assert.equal(await Self.control('restart'), null);
    assert.deepEqual(Self.Ran, [Boot]);
  }
  // "Input/output error": loaded by somebody else in the meantime.
  const There = launchd({ on: { bootstrap: (State) => (runs(9)(State), 5) } });
  assert.equal(await There.control('start'), null);
});

test('a job that does not run is a failure, with what is known about it', async () => {
  const why = (Action, Options) => launchd(Options).control(Action);
  const Crash = { kickstart: (State) => void (State.Job = { Pid: null, ExitCode: 78 }) };
  assert.match(await why('start', { Loaded: {}, on: Crash }), /not stay running: .* exit code 78$/);
  const Killed = { kickstart: (State) => void (State.Job = { Pid: null, ExitCode: -6 }) };
  assert.match(await why('start', { Loaded: {}, on: Killed }), /ended by signal 6$/);
  assert.match(await why('start', { on: { bootstrap: () => 119 } }), /started: it is disabled$/);
  assert.match(
    await why('start', { on: { bootstrap: () => 5 } }),
    /did not accept its launchd file/
  );
  assert.match(await why('start', { File: null }), /launchd file was not found$/);
  // The old process is still there: that is no restart.
  const Not = { Loaded: { Pid: 5 }, on: { kickstart: () => 1 } };
  assert.match(await why('restart', Not), /could not be restarted: .* error 1$/);
});

// As a real Mac behaves (macOS 26.6), not as the man page has it.
test('a job whose program could not be run is loaded anew, not kicked for ever', async () => {
  const Failed = (State) => void (State.Job = { Label: 'x', Pid: null, ExitCode: 78 });
  const Options = {
    Loaded: { ExitCode: 78 },
    on: { bootout: (State) => void (State.Job = null), bootstrap: Failed },
  };
  for (const Action of ['start', 'restart']) {
    const { control, Ran } = launchd(Options);
    assert.match(await control(Action), /exit code 78$/);
    assert.deepEqual(Ran, ['bootout system/x', 'bootstrap system /Library/LaunchDaemons/x.plist']);
  }
  const Gone = launchd({ ...Options, File: null });
  assert.match(await Gone.control('start'), /launchd file was not found$/);
  assert.deepEqual(Gone.Ran, []);
});

test('a kick that launchd never answers is given up on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { control } = launchd({ Loaded: {}, on: { kickstart: () => new Promise(() => {}) } });
  const Answer = control('start');
  for (let i = 0; i < 20; i++) await Promise.resolve();
  t.mock.timers.tick(120_000);
  assert.match(await Answer, /could not be started: it did not respond in time$/);
});

test('a job that is not running is restarted without ending the run that begins', async () => {
  const { control, Ran } = launchd({ Loaded: { ExitCode: 0 }, on: { kickstart: runs(7) } });
  assert.equal(await control('restart'), null);
  assert.deepEqual(Ran, ['kickstart system/x']);
});

test('a job that ended and was started again by launchd did not stay running', async () => {
  const { control, State } = launchd({ Loaded: {}, on: { kickstart: runs(7) } });
  let Next = 7;
  State.OnLook = () => State.Job?.Pid && (State.Job.Pid = Next++);
  assert.match(await control('start'), /it ended, and launchd started it again$/);
});

test('macOS: the job is found by its label, in its own domain', async (t) => {
  const Root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-control-'));
  t.after(() => fs.rmSync(Root, { recursive: true, force: true }));
  const File = path.join(Root, 'another-name.plist');
  fs.writeFileSync(
    File,
    '<plist version="1.0"><dict><key>Label</key><string>com.x</string></dict></plist>'
  );
  const EMPTY = 'd = {\n\tservices = {\n\t}\n}\n';
  const Domains = [];
  const { Collector, _internal } = loadWithMocks(path.join(DIST, 'macos.js'), {
    '../Utils': NO_WAIT,
    './shared': {
      ...REAL_SHARED,
      RunCommand: async (_File, Args) => {
        Domains.push(Args[1]);
        return [null, EMPTY];
      },
    },
  });
  const Uid = process.getuid?.() ?? 0;
  for (const [Scope, Domain] of [
    ['system', 'system'],
    ['user', `gui/${Uid}`],
  ]) {
    _internal.Reset([{ Path: Root, Scope, BuiltIn: false }]);
    Domains.length = 0;
    const Ran = [];
    await Collector.Control({ Name: 'com.x', Scope }, 'start', async (...Args) => {
      Ran.push(Args);
      return said(5);
    });
    assert.deepEqual(Ran, [
      ['/bin/launchctl', ['bootstrap', Domain, `${Root}/another-name.plist`]],
    ]);
    assert.ok(Domains.every((Asked) => Asked === Domain));
  }
});

// --- Windows -------------------------------------------------------------------

const windows = () => require(path.join(DIST, 'windows-control.js'));
const answer = (What, Code, Names = []) =>
  `showtrak: ${What} ${Code} ${Buffer.from(Names.join('\n'), 'utf8').toString('base64')} end\r\n`;

test('the name of a service is never part of the script', () => {
  const Name = `x'; Remove-Item C:\\ \u2019 "$(1)" @ACTION@`;
  const Args = windows().PowerShellArguments(Name, 'restart');
  assert.deepEqual(Args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  const Script = Buffer.from(Args.at(-1), 'base64').toString('utf16le');
  assert.ok(!Script.includes('Remove-Item'));
  assert.ok(Script.includes(`FromBase64String('${Buffer.from(Name).toString('base64')}')`));
  assert.ok(Script.includes("$action = 'restart'"));
  assert.doesNotMatch(Script, /@[A-Z]+@/);
  // It has to fit on a command line, with the longest name Windows takes.
  const Longest = windows().PowerShellArguments('\u4e00'.repeat(256), 'restart');
  assert.ok(Longest.join(' ').length < 30_000);
});

test("Windows' answers in words for the operator", () => {
  const { ReadAnswer } = windows();
  const start = (What, Code, Names, Startup = 'automatic') =>
    ReadAnswer(answer(What, Code, Names), 'start', Startup);
  assert.equal(start('done', 0), null);
  assert.equal(start('start', 1058), 'It could not be started: it is disabled');
  assert.equal(start('start', 1068), 'It could not be started: a service it needs did not start');
  assert.equal(start('start', 1234), 'It could not be started: Windows error 1234');
  assert.equal(start('open', 0), 'It could not be started: Windows did not say why');
  assert.equal(start('ended', 'own42'), 'It did not stay running: it ended with its own error 42');
  assert.equal(start('ended', 1067), 'It did not stay running: it crashed');
  assert.equal(start('ended', 1359), 'It did not stay running: it ended with error 1359');
  assert.match(start('ended', 0), /ended by itself right away$/);
  assert.equal(start('ended', 0, [], 'manual'), null, 'it did what it was started for');
  assert.match(start('ended', 'never', [], 'manual'), /before it had started$/);

  const Two = ['Audio \u201cA\u201d', 'B\u00e9'];
  const other = (Action, What, Code) => ReadAnswer(answer(What, Code, Two), Action, 'manual');
  assert.equal(
    other('stop', 'needed', 1051),
    'It was not stopped, because running services need it: Audio \u201cA\u201d, B\u00e9'
  );
  assert.match(
    other('restart', 'stop', 1052),
    /B\u00e9, which needs it, did not stop \(it does not/
  );
  assert.match(other('restart', 'start', 2), /program was not found\. Also stopped now: Audio/);
  assert.match(other('restart', 'needing', 1069), /^It was restarted, but .* its account\)$/);
});

test('PowerShell that says nothing is a failure, without what it printed', () => {
  const { ReadAnswer } = windows();
  for (const Output of ['', 'Zugriff verweigert\r\n', 'showtrak: done 0'])
    assert.equal(
      ReadAnswer(Output, 'stop', null),
      'It could not be stopped: Windows PowerShell did not answer'
    );
});

test('a per-user service is acted on under its full name', async () => {
  const Rows = [
    'cbdhsvc_1a2b3\tClipboard\t240\t1\t0\t1077\t0\t2\t-1',
    'cbdhsvc_99f\tClipboard\t240\t4\t77\t0\t0\t2\t-1',
  ];
  const { Collector } = loadWithMocks(path.join(DIST, 'windows.js'), {
    '../PowerShell': {
      ...loadWithMocks(path.join(DIST, '..', 'PowerShell', 'index.js'), {
        '../Logger': { CreateLogger: () => createSilentLogger() },
      }),
      RunPowerShell: async () => [null, `services 2\n${Rows.join('\n')}\nend\n`],
    },
  });
  const [, { Services }] = await Collector.Collect();
  const Ran = [];
  const Run = async (File, Args) => {
    Ran.push([File, Buffer.from(Args.at(-1), 'base64').toString('utf16le')]);
    return said(0, '', answer('done', 0));
  };
  assert.equal(await Collector.Control(Services[0], 'stop', Run), null);
  assert.match(
    Ran[0][0],
    /^[A-Z]:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i
  );
  assert.ok(Ran[0][1].includes(Buffer.from('cbdhsvc_99f').toString('base64')), 'the one reported');
  const Gone = await Collector.Control({ Name: 'other', Scope: 'user' }, 'stop', Run);
  assert.match(Gone, /signed in/);
  assert.equal(Ran.length, 1);
});
