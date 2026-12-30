const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const { createFakePowerShell, tagged } = require('./helpers/fake-powershell');

// Windows services: the shim's rows (recorded on Windows 11, as an ordinary
// account), and what `sc.exe queryex` prints when it is run as administrator.

const DIST = path.join(__dirname, '..', 'dist', 'Modules', 'ServiceMonitor');

const ROWS = [
  'Spooler\tPrint Spooler\t272\t4\t3120\t0\t0\t2\t-1',
  'BITS\tBackground Intelligent Transfer Service\t32\t1\t0\t0\t0\t3\t1',
  'ALG\tApplication Layer Gateway Service\t16\t1\t0\t1077\t0\t3\t-1',
  'MapsBroker\tDownloaded Maps Manager\t16\t1\t0\t1077\t0\t2\t1',
  'ShowPlayer\tShow Player\t16\t1\t0\t1066\t3\t2\t-1',
  'Crasher\tCrasher\t16\t1\t0\t1067\t0\t4\t-1',
  'LSM\tLocal Session Manager\t48\t4\t712\t0\t0\t-1\t-1',
  'cbdhsvc_37b12\tClipboard User Service_37b12\t240\t4\t5476\t0\t0\t2\t-1',
  'AarSvc_37b12\tAgent Activation Runtime_37b12\t224\t1\t0\t1077\t0\t3\t-1',
  'ZTHELPER\tZTDNS Helper service\t16\t0\t0\t0\t0\t3\t-1',
];
const rows = (List = ROWS) => `\r\nservices ${List.length}\r\n${List.join('\r\n')}\r\nend\r\n`;

const SC_ENGLISH = [
  '',
  'SERVICE_NAME: ADPSvc',
  'DISPLAY_NAME: ADPSvc',
  '        TYPE               : 20  WIN32_SHARE_PROCESS  ',
  '        STATE              : 1  STOPPED ',
  '        WIN32_EXIT_CODE    : 1077  (0x435)',
  '        SERVICE_EXIT_CODE  : 0  (0x0)',
  '        CHECKPOINT         : 0x0',
  '        WAIT_HINT          : 0x0',
  '        PID                : 0',
  '        FLAGS              : ',
  '',
  'SERVICE_NAME: ZTHELPER',
  'DISPLAY_NAME: ZTDNS: Helper (service)',
  '        TYPE               : 10  WIN32_OWN_PROCESS  ',
  '        STATE              : 4  RUNNING ',
  '                                (STOPPABLE, NOT_PAUSABLE, ACCEPTS_SHUTDOWN)',
  '        WIN32_EXIT_CODE    : 0  (0x0)',
  '        SERVICE_EXIT_CODE  : 0  (0x0)',
  '        CHECKPOINT         : 0x0',
  '        WAIT_HINT          : 0x0',
  '        PID                : 4312',
  '        FLAGS              : ',
  '',
].join('\r\n');

// The same in German: other labels, and the code page of a console, which is
// not UTF-8.
const SC_GERMAN = SC_ENGLISH.replaceAll('TYPE     ', 'TYP      ')
  .replaceAll('STATE ', 'STATUS')
  .replaceAll('WIN32_EXIT_CODE   ', 'WIN32_BEENDIGUNGSCODE')
  .replaceAll('SERVICE_EXIT_CODE ', 'DIENST_BEENDIGUNGSCODE')
  .replaceAll('CHECKPOINT', 'PR\ufffdFPUNKT')
  .replaceAll('WAIT_HINT ', 'WARTEHINWEIS')
  .replaceAll('RUNNING', 'WIRD AUSGEF\ufffdHRT');

function load(host, oneShot) {
  const Fake = createFakePowerShell({ host, oneShot });
  const Windows = loadWithMocks(path.join(DIST, 'windows.js'), {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../PowerShell': Fake.PowerShell,
  });
  Windows.Collector.ForgetAdministrator();
  return { ...Windows, ...Fake };
}

const byName = (Services) => Object.fromEntries(Services.map((Entry) => [Entry.Name, Entry]));

test('states, start types and exit codes', () => {
  const Found = byName(load().ParseWindowsServices(rows()));
  assert.deepEqual(Found.Spooler, {
    Name: 'Spooler',
    Scope: 'system',
    DisplayName: 'Print Spooler',
    State: 'running',
    Pid: 3120,
    ExitCode: null,
    Startup: 'automatic',
  });
  const short = (Name) => [Found[Name].State, Found[Name].Startup, Found[Name].ExitCode];
  assert.deepEqual(short('BITS'), ['stopped', 'manual', 0]);
  assert.deepEqual(short('ALG'), ['stopped', 'manual', null], 'never started is no error');
  assert.deepEqual(short('MapsBroker'), ['stopped', 'delayed', null]);
  assert.deepEqual(short('ShowPlayer'), ['failed', 'automatic', 3], "the service's own code");
  assert.deepEqual(short('Crasher'), ['failed', 'disabled', 1067]);
  // Its state is readable, which is what anybody needs: not one to ask rights for.
  assert.deepEqual(short('LSM'), ['running', null, null]);
  assert.equal(Found.LSM.NeedsAdministrator, undefined);
  assert.equal(Found.Crasher.DisplayName, null, 'nothing but its name');
});

test("a per-user service keeps its name across sign-ins, and one person's is reported", () => {
  const { ParseWindowsServices } = load();
  const Found = byName(ParseWindowsServices(rows()));
  assert.equal(Found.cbdhsvc.Scope, 'user');
  assert.equal(Found.cbdhsvc.DisplayName, 'Clipboard User Service');
  assert.equal(Found.AarSvc.State, 'stopped');

  const Two = ParseWindowsServices(
    rows([
      'cbdhsvc_1a2b3\tClipboard User Service_1a2b3\t240\t1\t0\t1077\t0\t2\t-1',
      'cbdhsvc_99f\tClipboard User Service_99f\t240\t4\t77\t0\t0\t2\t-1',
      'cbdhsvc\tClipboard User Service\t96\t1\t0\t1077\t0\t2\t-1',
    ])
  );
  assert.deepEqual(
    Two.map((Entry) => [Entry.Name, Entry.Scope, Entry.State, Entry.Pid]),
    [['cbdhsvc', 'user', 'running', 77]],
    'without the template, which never runs'
  );
});

test('an answer that is cut short, or none, is an error and not fewer services', () => {
  const { ParseWindowsServices } = load();
  assert.throws(() => ParseWindowsServices(''));
  assert.throws(() => ParseWindowsServices(rows().replace('\r\nend', '')));
  assert.throws(() => ParseWindowsServices(rows().replace('services 10', 'services 11')));
});

test('sc.exe is read by its numbers, whatever the language of Windows', () => {
  const { ParseScQuery } = load();
  const Expected = [
    ['adpsvc', { State: 'stopped', Pid: null, ExitCode: null }],
    ['zthelper', { State: 'running', Pid: 4312, ExitCode: null }],
  ];
  assert.deepEqual([...ParseScQuery(SC_ENGLISH)], Expected);
  assert.ok(SC_GERMAN.includes('WIN32_BEENDIGUNGSCODE'));
  assert.deepEqual([...ParseScQuery(SC_GERMAN)], Expected);
  assert.equal(ParseScQuery('[SC] OpenSCManager FAILED 5:\r\n\r\nAccess is denied.').size, 0);
});

test('a hidden service is unknown until it is read as administrator', async () => {
  const { Collector } = load(() => rows());
  const collect = async () => {
    const [Failed, Reading] = await Collector.Collect();
    assert.equal(Failed, null);
    return { ...Reading, Service: byName(Reading.Services).ZTHELPER };
  };
  const Before = await collect();
  assert.equal(Before.Hidden, true);
  assert.equal(Before.AdministratorEveryMs, 30_000);
  assert.equal(Before.Service.State, 'unknown');
  assert.equal(Before.Service.Startup, 'manual');
  assert.equal(Before.Service.NeedsAdministrator, true);

  const Asked = [];
  const Failed = await Collector.ReadAsAdministrator(async (File, Args) => {
    Asked.push([File, ...Args]);
    return [null, SC_GERMAN];
  });
  assert.equal(Failed, null);
  assert.match(Asked[0][0], /^[A-Z]:\\Windows\\System32\\sc\.exe$/i);
  const After = await collect();
  assert.equal(After.Hidden, true);
  assert.equal(After.AdministratorEveryMs, 30_000, 'read again: nothing else says what it does');
  assert.deepEqual(After.Service, {
    Name: 'ZTHELPER',
    Scope: 'system',
    DisplayName: 'ZTDNS Helper service',
    State: 'running',
    Pid: 4312,
    ExitCode: null,
    Startup: 'manual',
  });

  // The rights are gone, or the read fails: what was read then says nothing now.
  Collector.ForgetAdministrator();
  assert.equal((await collect()).Service.NeedsAdministrator, true);
  await Collector.ReadAsAdministrator(async () => [null, SC_ENGLISH]);
  assert.equal((await collect()).Service.State, 'running');
  assert.ok(await Collector.ReadAsAdministrator(async () => [new Error('gone'), null]));
  assert.equal((await collect()).Service.State, 'unknown');
});

test('hidden services that only lie there are looked at less often', async () => {
  const every = async (Start, State) => {
    const { Collector } = load(() => rows([`ZTHELPER\tHelper\t16\t0\t0\t0\t0\t${Start}\t-1`]));
    await Collector.ReadAsAdministrator(async () => [
      null,
      SC_ENGLISH.replace('4  RUNNING', State),
    ]);
    return (await Collector.Collect())[1].AdministratorEveryMs;
  };
  assert.equal(await every(3, '1  STOPPED'), 300_000);
  assert.equal(await every(3, '4  RUNNING'), 30_000);
  assert.equal(await every(2, '1  STOPPED'), 30_000, 'one that ought to run');
});

test('one that administrators are kept out of as well does not ask for them for ever', async () => {
  const { Collector } = load(() => rows());
  await Collector.ReadAsAdministrator(async () => [null, SC_ENGLISH.replace(/ZTHELPER/g, 'Other')]);
  const [, Reading] = await Collector.Collect();
  const Service = byName(Reading.Services).ZTHELPER;
  assert.equal(Service.State, 'unknown');
  assert.equal(Service.NeedsAdministrator, undefined);
});

test('PowerShell that fails is an error; one that cannot be kept running is asked once', async () => {
  const Slow = load(() => tagged('timed out', 'ETIMEDOUT'));
  assert.match((await Slow.Collector.Collect())[0].message, /did not list its services/);
  assert.equal(Slow.oneShots.length, 0);

  const Without = load(null, () => rows(['Spooler\tPrint Spooler\t272\t4\t0\t0\t0\t2\t-1']));
  const [Failed, Reading] = await Without.Collector.Collect();
  assert.equal(Failed, null);
  assert.equal(Reading.Services[0].State, 'running');
  assert.match(Without.oneShots[0].script, /Get-Service/);
  assert.doesNotMatch(Without.oneShots[0].script, /Add-Type/);
});

test('each request is one line, as the host needs it', async () => {
  const { Collector, hostRuns } = load(() => rows());
  await Collector.Collect();
  assert.equal(hostRuns[0].host, 'PowerShell:WMI');
  assert.doesNotMatch(hostRuns[0].script, /\n/);
  assert.doesNotMatch(hostRuns[0].options.Prelude.Script, /\n/);
});
