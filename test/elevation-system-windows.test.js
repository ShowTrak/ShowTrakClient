const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Elevation/system.ts on Windows: what whoami and Task
// Scheduler are asked about the administrator helper, registering its task
// (through a prompt for approval, or directly when already elevated), and
// starting it. Every program goes through a fake `Run` that answers from a
// table (test/helpers/elevation-system-machine.js): nothing here reaches
// whoami, Task Scheduler or PowerShell.

const { InstallHelper, ProbeHelper, RendezvousFileFor, StartTask, TaskNameOf } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'system.js')
);
const {
  FIVE_MINUTES,
  GROUPS_ADMINISTRATOR,
  GROUPS_ELEVATED,
  GROUPS_STANDARD,
  INSTALLABLE,
  INSTALLED,
  NOT_AVAILABLE,
  NO_SUCH_TASK,
  POWERSHELL,
  SCHTASKS,
  SID,
  WHOAMI,
  WINDOWS,
  WINDOWS_STUB,
  argumentsOf,
  assertProbe,
  createMachine,
  either,
  program,
  windows,
} = require('./helpers/elevation-system-machine');

// What `schtasks /query /xml` prints for a registered task.
function registeredTask({ Command, Arguments, RunLevel = 'HighestAvailable', Enabled = true }) {
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Author>ShowTrak Client</Author>',
    '    <URI>\\ShowTrak\\Client Administrator Helper (op)</URI>',
    '  </RegistrationInfo>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${SID}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    `      <RunLevel>${RunLevel}</RunLevel>`,
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>',
    `    <Enabled>${Enabled}</Enabled>`,
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>4</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${Command}</Command>`,
    `      <Arguments>${Arguments}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

// The arguments the task for WINDOWS is registered with. The note's path has a
// space in it, so Windows wants it in quotes.
const windowsArguments = (Facts) =>
  `--administrator-helper "--rendezvous=${RendezvousFileFor(Facts)}"`;

// --- Windows: asking -------------------------------------------------------------

test('Windows: an account it cannot name gets no helper, and Task Scheduler is not asked', async () => {
  for (const Who of ['', 'ERROR: Access is denied.\r\n', '"stage-pc\\op"\r\n']) {
    const { Facts, Calls, Written } = createMachine(WINDOWS, windows({ Who }));
    const Manual = assertProbe(
      await ProbeHelper(Facts),
      NOT_AVAILABLE,
      /did not say which account/
    );
    assert.equal(Manual, null);
    assert.deepEqual(Written, []);
    assert.deepEqual(argumentsOf(Calls), [
      [WHOAMI, '/user', '/fo', 'csv', '/nh'],
      [WHOAMI, '/groups', '/fo', 'csv', '/nh'],
    ]);
  }
});

test('Windows: an account that is not an administrator has no rights for a helper to use', async () => {
  const { Facts, Calls, Written } = createMachine(WINDOWS, windows({ Groups: GROUPS_STANDARD }));
  const Manual = assertProbe(await ProbeHelper(Facts), NOT_AVAILABLE, /not an administrator/);
  assert.equal(Manual, null);
  assert.deepEqual(Written, []);
  assert.ok(
    Calls.every((Call) => Call.File === WHOAMI),
    'only whoami was run'
  );
});

test('Windows: a task registered for this copy of the client counts as installed, and is removable', async () => {
  const Probing = createMachine(WINDOWS);
  const Registered = registeredTask({
    // Windows does not care about the case of a path; neither does the match.
    Command: WINDOWS_STUB.toUpperCase(),
    Arguments: windowsArguments(Probing.Facts),
  });
  for (const Groups of [GROUPS_ADMINISTRATOR, GROUPS_ELEVATED]) {
    const { Facts, Calls, Written } = createMachine(
      WINDOWS,
      windows({ Groups, Tasks: { '/query': { Code: 0, Stdout: Registered } } })
    );
    const Manual = assertProbe(await ProbeHelper(Facts), INSTALLED, /^Installed\./);
    assert.equal(Manual, null);
    assert.deepEqual(Written, []);
    assert.deepEqual(argumentsOf(Calls).at(-1), [
      SCHTASKS,
      '/query',
      '/tn',
      TaskNameOf(Facts, { Name: 'op' }),
      '/xml',
    ]);
  }
});

test('Windows: a task for a copy of the client somewhere else is not this one, and can be installed again', async () => {
  const Probing = createMachine(WINDOWS);
  const Registered = registeredTask({
    Command: 'C:\\Old\\ShowTrak Client.exe',
    Arguments: windowsArguments(Probing.Facts),
  });
  const { Facts, Written } = createMachine(
    WINDOWS,
    windows({ Tasks: { '/query': { Code: 0, Stdout: Registered } } })
  );
  const Manual = assertProbe(
    await ProbeHelper(Facts),
    INSTALLABLE,
    /not one that starts this copy of ShowTrak Client/
  );
  assert.match(Manual, /^schtasks \/create /);
  assert.equal(Written.length, 1, 'the task to register is ready');
});

test('Windows: no task means not installed, with the task written for Task Scheduler to read', async () => {
  const { Facts, Calls, Written } = createMachine(
    WINDOWS,
    windows({ Tasks: { '/query': NO_SUCH_TASK } })
  );
  const TaskName = TaskNameOf(Facts, { Name: 'op' });
  const XmlFile = path.join(WINDOWS.ProfileDirectory, 'AdministratorHelper-task.xml');

  const Manual = assertProbe(await ProbeHelper(Facts), INSTALLABLE, /^Not installed\./);
  // The name and the file both have spaces in them: quoted as Windows reads them.
  assert.equal(Manual, `schtasks /create /tn "${TaskName}" /xml "${XmlFile}" /f`);
  assert.deepEqual(argumentsOf(Calls).at(-1), [SCHTASKS, '/query', '/tn', TaskName, '/xml']);

  // UTF-16 with a byte order mark, which is what schtasks insists on.
  assert.equal(Written.length, 1);
  assert.equal(Written[0].File, XmlFile);
  assert.ok(Buffer.isBuffer(Written[0].Contents));
  assert.deepEqual([...Written[0].Contents.subarray(0, 2)], [0xff, 0xfe]);
  const Xml = Written[0].Contents.subarray(2).toString('utf16le');
  assert.ok(Xml.startsWith('<?xml version="1.0" encoding="UTF-16"?>\r\n<Task '), Xml);

  // This account, with the most rights it has, starting the program that
  // survives an update (not the folder of the version running now).
  assert.ok(Xml.includes(`<UserId>${SID}</UserId>`), Xml);
  assert.ok(Xml.includes('<RunLevel>HighestAvailable</RunLevel>'), Xml);
  assert.ok(Xml.includes(`<Command>${WINDOWS_STUB}</Command>`), Xml);
  assert.ok(
    Xml.includes(
      `<Arguments>--administrator-helper &quot;--rendezvous=${RendezvousFileFor(Facts)}&quot;</Arguments>`
    ),
    Xml
  );

  // Once registered, that same task is what the next look finds installed.
  const After = createMachine(WINDOWS, windows({ Tasks: { '/query': { Code: 0, Stdout: Xml } } }));
  assertProbe(await ProbeHelper(After.Facts), INSTALLED, /^Installed\./);
  assert.deepEqual(After.Written, []);
});

test("Windows' own tools are run from the system folder, wherever Windows is", async () => {
  const ran = async (Env) => {
    const { Facts, Calls } = createMachine(
      { ...WINDOWS, Env },
      either(windows({ Tasks: { '/query': NO_SUCH_TASK } }), program('powershell.exe', { Code: 0 }))
    );
    await ProbeHelper(Facts);
    await InstallHelper(Facts);
    return [...new Set(Calls.map((Call) => Call.File))];
  };
  assert.deepEqual(await ran({ SystemRoot: 'D:\\WinNT', windir: 'E:\\Other' }), [
    'D:\\WinNT\\System32\\whoami.exe',
    'D:\\WinNT\\System32\\schtasks.exe',
    'D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ]);
  assert.deepEqual(await ran({ windir: 'E:\\Other' }), [
    'E:\\Other\\System32\\whoami.exe',
    'E:\\Other\\System32\\schtasks.exe',
    'E:\\Other\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ]);
  // Told nothing (and a PATH that leads elsewhere changes nothing).
  assert.deepEqual(await ran({ PATH: 'C:\\Evil' }), [WHOAMI, SCHTASKS, POWERSHELL]);
});

// --- Windows: installing ---------------------------------------------------------

test('Windows, not elevated: the task is registered through a prompt for approval', async () => {
  const { Facts, Calls, Written } = createMachine(
    WINDOWS,
    either(windows(), program('powershell.exe', { Code: 0 }))
  );
  const TaskName = TaskNameOf(Facts, { Name: 'op' });
  const XmlFile = path.join(WINDOWS.ProfileDirectory, 'AdministratorHelper-task.xml');

  assert.deepEqual(await InstallHelper(Facts), { Ok: true, Error: null });
  assert.equal(Written.length, 1);
  assert.equal(Written[0].File, XmlFile);
  assert.deepEqual(Calls.at(-1), {
    File: POWERSHELL,
    Args: [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `try { $P = Start-Process -FilePath '${SCHTASKS}' ` +
        `-ArgumentList '/create /tn "${TaskName}" /xml "${XmlFile}" /f' ` +
        '-Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $P.ExitCode } catch { exit 1223 }',
    ],
    TimeoutMs: FIVE_MINUTES,
  });
  // Task Scheduler itself was never run from here: it would have been refused.
  assert.ok(
    Calls.every((Call) => Call.File !== SCHTASKS),
    'schtasks was only run through the prompt'
  );
});

test('Windows: an apostrophe in the account name cannot end the PowerShell text early', async () => {
  const { Facts, Calls } = createMachine(
    WINDOWS,
    either(
      windows({ Who: `"stage-pc\\o'brien","${SID}"\r\n` }),
      program('powershell.exe', { Code: 0 })
    )
  );
  assert.deepEqual(await InstallHelper(Facts), { Ok: true, Error: null });
  const Script = Calls.at(-1).Args.at(-1);
  assert.match(Script, /Client Administrator Helper \(o''brien\)/);
  // Every quote in the text is one that was doubled, or opens or closes it.
  const Text = /-ArgumentList ('.*') -Verb RunAs/.exec(Script)[1];
  assert.equal(Text.slice(1, -1).replace(/''/g, '').includes("'"), false, Text);
});

test('Windows: approval that is not given is told from Task Scheduler refusing', async () => {
  const outcome = async (Code) =>
    InstallHelper(
      createMachine(WINDOWS, either(windows(), program('powershell.exe', { Code }))).Facts
    );
  // 1223: the prompt was answered "No" (or there was nobody to show it to).
  assert.deepEqual(await outcome(1223), { Ok: false, Error: 'Approval was not given.' });
  assert.deepEqual(await outcome(1), { Ok: false, Error: 'Task Scheduler refused.' });
  assert.deepEqual(await outcome(null), { Ok: false, Error: 'Task Scheduler refused.' });
});

test('Windows, already elevated: Task Scheduler is asked directly, with no prompt', async () => {
  const Created = createMachine(
    WINDOWS,
    windows({ Groups: GROUPS_ELEVATED, Tasks: { '/create': { Code: 0 } } })
  );
  const TaskName = TaskNameOf(Created.Facts, { Name: 'op' });
  const XmlFile = path.join(WINDOWS.ProfileDirectory, 'AdministratorHelper-task.xml');
  assert.deepEqual(await InstallHelper(Created.Facts), { Ok: true, Error: null });
  assert.deepEqual(argumentsOf(Created.Calls).at(-1), [
    SCHTASKS,
    '/create',
    '/tn',
    TaskName,
    '/xml',
    XmlFile,
    '/f',
  ]);
  assert.ok(
    Created.Calls.every((Call) => Call.File !== POWERSHELL),
    'nobody was prompted'
  );

  const refused = async (Result) =>
    InstallHelper(
      createMachine(WINDOWS, windows({ Groups: GROUPS_ELEVATED, Tasks: { '/create': Result } }))
        .Facts
    );
  assert.deepEqual(await refused({ Code: 1, Stderr: 'ERROR: The task XML is malformed.\r\n' }), {
    Ok: false,
    Error: 'ERROR: The task XML is malformed.',
  });
  assert.deepEqual(await refused({ Code: 1 }), { Ok: false, Error: 'Task Scheduler refused.' });
});

test('Windows: installing is refused for an account with no administrator rights, with nothing written or run', async () => {
  const Standard = createMachine(
    WINDOWS,
    either(windows({ Groups: GROUPS_STANDARD }), program('powershell.exe', { Code: 0 }))
  );
  assert.deepEqual(await InstallHelper(Standard.Facts), {
    Ok: false,
    Error: 'This Windows account is not an administrator.',
  });
  assert.deepEqual(Standard.Written, []);
  assert.ok(
    Standard.Calls.every((Call) => Call.File === WHOAMI),
    'only whoami was run'
  );

  const Unknown = createMachine(
    WINDOWS,
    either(windows({ Who: '' }), program('powershell.exe', { Code: 0 }))
  );
  assert.deepEqual(await InstallHelper(Unknown.Facts), {
    Ok: false,
    Error: 'Windows did not say which account this is.',
  });
  assert.deepEqual(Unknown.Written, []);
  assert.ok(Unknown.Calls.every((Call) => Call.File === WHOAMI));
});

test('Windows: a profile folder that cannot be written to leaves nothing to install with', async () => {
  const Unwritable = {
    ...WINDOWS,
    WriteFile: () => {
      throw new Error('EPERM: operation not permitted');
    },
  };
  const Asking = createMachine(Unwritable, windows({ Tasks: { '/query': NO_SUCH_TASK } }));
  const Manual = assertProbe(await ProbeHelper(Asking.Facts), NOT_AVAILABLE, /^Not installed\./);
  assert.equal(Manual, null);

  const Installing = createMachine(
    Unwritable,
    either(windows(), program('powershell.exe', { Code: 0 }))
  );
  assert.deepEqual(await InstallHelper(Installing.Facts), {
    Ok: false,
    Error: 'Could not write the task to install.',
  });
  assert.ok(Installing.Calls.every((Call) => Call.File === WHOAMI));
});

// --- Windows: starting -----------------------------------------------------------

test("Windows: the helper is started by asking Task Scheduler to run this account's task", async () => {
  const { Facts, Calls } = createMachine(WINDOWS, windows({ Tasks: { '/run': { Code: 0 } } }));
  assert.deepEqual(await StartTask(Facts), { Ok: true, Error: null });
  assert.deepEqual(argumentsOf(Calls).at(-1), [
    SCHTASKS,
    '/run',
    '/tn',
    TaskNameOf(Facts, { Name: 'op' }),
  ]);
});

test("Windows: a task that will not start says why, in Task Scheduler's words when it has any", async () => {
  const outcome = async (Result) =>
    StartTask(createMachine(WINDOWS, windows({ Tasks: { '/run': Result } })).Facts);
  assert.deepEqual(
    await outcome({ Code: 1, Stderr: 'ERROR: The system cannot find the file specified.\r\n' }),
    { Ok: false, Error: 'ERROR: The system cannot find the file specified.' }
  );
  assert.deepEqual(await outcome({ Code: 1, Stdout: 'ERROR: Access is denied.\r\n' }), {
    Ok: false,
    Error: 'ERROR: Access is denied.',
  });
  assert.deepEqual(await outcome({ Code: 1 }), { Ok: false, Error: 'Task Scheduler refused.' });

  // An account Windows cannot name has no task to ask for.
  const Unknown = createMachine(WINDOWS, windows({ Who: '', Tasks: { '/run': { Code: 0 } } }));
  assert.deepEqual(await StartTask(Unknown.Facts), {
    Ok: false,
    Error: 'Windows did not say which account this is.',
  });
  assert.ok(Unknown.Calls.every((Call) => Call.File === WHOAMI));
});
