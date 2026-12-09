const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Covers src/Modules/Elevation/system.ts: what the system is asked about the
// administrator helper (can it be started with administrator rights?), what is
// written and run to install it, and what removes it. Every program goes
// through a fake `Run` that answers from a table, so nothing here reaches sudo,
// Task Scheduler, osascript, pkexec or PowerShell. Only the last two tests
// touch the real machine: `Run` itself (with node as the program) and the
// file-writing half of `RealFacts` (in a temp folder).

const {
  CommandFor,
  FindSudo,
  InstallHelper,
  ProbeHelper,
  RealFacts,
  RemovalCommand,
  RendezvousFileFor,
  Run,
  StartTask,
  TaskNameOf,
} = require(path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'system.js'));

const FIVE_MINUTES = 5 * 60 * 1000;
const SUDO = '/usr/bin/sudo';

const MAC = {
  Platform: 'darwin',
  ExecPath: '/Applications/ShowTrak Client.app/Contents/MacOS/ShowTrak Client',
  Uid: 501,
  HomeDirectory: '/Users/op',
  ProfileDirectory: '/Users/op/Library/Application Support/ShowTrakClient/Profile',
  Existing: [SUDO],
};

const LINUX = {
  Platform: 'linux',
  ExecPath: '/opt/ShowTrak Client/showtrak-client',
  Uid: 1000,
  HomeDirectory: '/home/op',
  ProfileDirectory: '/home/op/.config/ShowTrakClient/Profile',
  Existing: [SUDO, '/usr/bin/pkexec'],
};

// An installed copy: each version in its own folder, with the small program
// beside them that starts the newest. The client's files are on another drive,
// in a folder with a space in its name.
const WINDOWS_STUB = 'C:\\Users\\op\\AppData\\Local\\ShowTrakClient\\ShowTrak Client.exe';
const WINDOWS = {
  Platform: 'win32',
  // The machine's own name, as `whoami` puts it before the account's (WHO).
  Env: { SystemRoot: 'C:\\Windows', COMPUTERNAME: 'STAGE-PC' },
  ExecPath: 'C:\\Users\\op\\AppData\\Local\\ShowTrakClient\\app-3.32.0\\ShowTrak Client.exe',
  Uid: null,
  HomeDirectory: 'C:\\Users\\op',
  ProfileDirectory: 'D:\\Show Data\\ShowTrakClient\\Profile',
  Existing: [WINDOWS_STUB],
};
const WHOAMI = 'C:\\Windows\\System32\\whoami.exe';
const SCHTASKS = 'C:\\Windows\\System32\\schtasks.exe';
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

const SID = 'S-1-5-21-1004336348-1177238915-682003330-1001';
// `whoami /user /fo csv /nh`
const WHO = `"stage-pc\\op","${SID}"\r\n`;
// `whoami /groups /fo csv /nh`: a standard account, an administrator who is
// not running elevated, and one who is.
const GROUP_EVERYONE =
  '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"';
const LABEL_MEDIUM = '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""';
const LABEL_HIGH = '"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""';
const GROUPS_STANDARD = [
  GROUP_EVERYONE,
  '"BUILTIN\\Users","Alias","S-1-5-32-545","Mandatory group, Enabled by default, Enabled group"',
  LABEL_MEDIUM,
  '',
].join('\r\n');
const GROUPS_ADMINISTRATOR = [
  GROUP_EVERYONE,
  '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"',
  LABEL_MEDIUM,
  '',
].join('\r\n');
const GROUPS_ELEVATED = [
  GROUP_EVERYONE,
  '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Mandatory group, Enabled by default, Enabled group, Group owner"',
  LABEL_HIGH,
  '',
].join('\r\n');

// A machine that exists only here. `Answer(File, Args)` says what a program
// prints and how it ends; anything it leaves unanswered fails, as a program
// that is not there or says no would.
//
// Which sudo it is (`sudo --version`) is answered here and kept apart from
// `Calls`: it is asked only when a rule has a space to write, asks nothing of
// sudo's rules, and would otherwise be in the way of every list of calls below.
function createMachine(Overrides = {}, Answer = () => null) {
  const { Existing = [], SudoVersion = 'Sudo version 1.9.17p2\n', ...Rest } = Overrides;
  const Present = new Set(Existing);
  const Calls = [];
  const Written = [];
  const Asked = [];
  const Versions = [];
  const Facts = {
    Platform: 'linux',
    Env: {},
    ExecPath: '/opt/showtrak-client',
    AppPath: null,
    Uid: 1000,
    HomeDirectory: '/home/op',
    ProfileDirectory: '/home/op/profile',
    Exists: (File) => {
      Asked.push(File);
      return Present.has(File);
    },
    WriteFile: (File, Contents, Mode) => {
      Written.push({ File, Contents, Mode });
    },
    Run: async (File, Args, TimeoutMs) => {
      if (path.posix.basename(File) === 'sudo' && Args.length === 1 && Args[0] === '--version') {
        Versions.push(File);
        return { Code: 0, Stdout: SudoVersion, Stderr: '' };
      }
      Calls.push({ File, Args, TimeoutMs });
      return { Code: 1, Stdout: '', Stderr: '', ...Answer(File, Args) };
    },
    ...Rest,
  };
  return { Facts, Calls, Written, Asked, Versions };
}

// The first of several tables that has an answer.
function either(...Answers) {
  return (File, Args) => {
    for (const Answer of Answers) {
      const Result = Answer(File, Args);
      if (Result) return Result;
    }
    return null;
  };
}

// sudo, asked the two things the probe asks: may this account start this
// command (`-l`), and may it start anything at all (`true`), without a password?
function sudo({ Rule = false, Everything = false } = {}) {
  const Refused = { Code: 1, Stderr: 'sudo: a password is required\n' };
  return (File, Args) => {
    if (path.posix.basename(File) !== 'sudo') return null;
    if (Args.includes('-l')) {
      return Rule || Everything
        ? { Code: 0, Stdout: `${Args.slice(Args.indexOf('--') + 1).join(' ')}\n` }
        : Refused;
    }
    return Everything ? { Code: 0 } : Refused;
  };
}

// One program, by the name of its file, answering whatever it is asked.
function program(Name, Result) {
  return (File) => (path.win32.basename(File).toLowerCase() === Name ? Result : null);
}

// Windows: whoami, and Task Scheduler by what it is asked to do.
function windows({ Who = WHO, Groups = GROUPS_ADMINISTRATOR, Tasks = {} } = {}) {
  return (File, Args) => {
    const Name = path.win32.basename(File).toLowerCase();
    if (Name === 'whoami.exe') {
      return { Code: 0, Stdout: Args[0] === '/user' ? Who : Groups };
    }
    if (Name === 'schtasks.exe') return Tasks[Args[0]] ?? null;
    return null;
  };
}

const NO_SUCH_TASK = {
  Code: 1,
  Stderr: 'ERROR: The system cannot find the file specified.\r\n',
};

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

function assertProbe(Probe, Expected, Detail) {
  const { Detail: Said, ManualCommand, ...Flags } = Probe;
  assert.deepEqual(Flags, Expected, Said);
  assert.match(Said, Detail);
  return ManualCommand;
}

const NOT_AVAILABLE = { Installed: false, CanInstall: false, CanRemove: false };
const INSTALLABLE = { Installed: false, CanInstall: true, CanRemove: false };
const INSTALLED = { Installed: true, CanInstall: false, CanRemove: true };

const argumentsOf = (Calls) => Calls.map((Call) => [Call.File, ...Call.Args]);
const writtenTo = (Written, File) => Written.find((Entry) => Entry.File === File);

// --- macOS and Linux: asking -----------------------------------------------------

test('a machine with no sudo has nothing to start the helper with, and nothing is run to find out', async () => {
  for (const Base of [MAC, LINUX]) {
    const { Facts, Calls, Written } = createMachine({ ...Base, Existing: [] });
    const Manual = assertProbe(await ProbeHelper(Facts), NOT_AVAILABLE, /no sudo/);
    assert.equal(Manual, null);
    assert.deepEqual(Calls, []);
    assert.deepEqual(Written, []);
  }
  // An account with no number (not something macOS or Linux has) is the same.
  const { Facts, Calls } = createMachine({ ...LINUX, Uid: null });
  assertProbe(await ProbeHelper(Facts), NOT_AVAILABLE, /no sudo/);
  assert.deepEqual(Calls, []);
});

test('sudo is looked for where systems install it, in order, and never on PATH', () => {
  const found = (Existing) => FindSudo(createMachine({ Existing }).Facts);
  assert.equal(found(['/usr/bin/sudo', '/usr/local/bin/sudo']), '/usr/bin/sudo');
  assert.equal(found(['/usr/local/bin/sudo', '/bin/sudo']), '/bin/sudo');
  assert.equal(found(['/usr/local/bin/sudo']), '/usr/local/bin/sudo');
  // NixOS keeps the one that works here.
  assert.equal(found(['/run/wrappers/bin/sudo']), '/run/wrappers/bin/sudo');
  assert.equal(found([]), null);

  // A sudo that is first on the user's PATH is not one of them.
  const { Facts, Asked } = createMachine({
    Env: { PATH: '/tmp/evil:/usr/bin' },
    Existing: ['/tmp/evil/sudo'],
  });
  assert.equal(FindSudo(Facts), null);
  assert.ok(Asked.length > 0);
  for (const File of Asked) {
    assert.ok(path.posix.isAbsolute(File), File);
    assert.ok(!File.startsWith('/tmp/'), File);
  }
});

test('the sudo that was found is the one that is asked', async () => {
  const { Facts, Calls } = createMachine(
    { ...LINUX, Existing: ['/run/wrappers/bin/sudo'] },
    sudo({ Rule: true })
  );
  assertProbe(await ProbeHelper(Facts), INSTALLED, /^Installed\./);
  assert.deepEqual(
    Calls.map((Call) => Call.File),
    ['/run/wrappers/bin/sudo', '/run/wrappers/bin/sudo']
  );
});

test('an account that already has sudo without a password needs nothing installed, and has nothing to remove', async () => {
  for (const Base of [MAC, LINUX]) {
    const { Facts, Written } = createMachine(Base, sudo({ Everything: true }));
    const Manual = assertProbe(
      await ProbeHelper(Facts),
      { Installed: true, CanInstall: false, CanRemove: false },
      /already has sudo without a password/
    );
    assert.equal(Manual, null);
    assert.deepEqual(Written, []);
  }
});

test('a rule that lets this account start the helper counts as installed, and is removable', async () => {
  const Mac = createMachine(MAC, sudo({ Rule: true }));
  const Manual = assertProbe(await ProbeHelper(Mac.Facts), INSTALLED, /^Installed\./);
  assert.equal(Manual, null);
  assert.deepEqual(Mac.Written, []);
  // Asked about exactly the command that would be started: this app, with the
  // flag that makes it the helper. Then about everything.
  // Both as if no password had been typed lately (-k): sudo lets somebody who
  // just used it in a terminal through for a few minutes, and that must not
  // read as a rule that needs none.
  assert.deepEqual(argumentsOf(Mac.Calls), [
    [SUDO, '-n', '-k', '-l', '--', MAC.ExecPath, '--administrator-helper'],
    [SUDO, '-n', '-k', 'true'],
  ]);

  // Linux: with what lets the app start as root at all.
  const Linux = createMachine(LINUX, sudo({ Rule: true }));
  assertProbe(await ProbeHelper(Linux.Facts), INSTALLED, /^Installed\./);
  assert.deepEqual(argumentsOf(Linux.Calls)[0], [
    SUDO,
    '-n',
    '-k',
    '-l',
    '--',
    LINUX.ExecPath,
    '--no-sandbox',
    '--ozone-platform=headless',
    '--administrator-helper',
  ]);
});

test('not installed: the rule and the script that installs it are written into the profile folder', async () => {
  const Cases = [
    {
      Base: MAC,
      Rule: '#501 ALL=(root) NOPASSWD: /Applications/ShowTrak\\ Client.app/Contents/MacOS/ShowTrak\\ Client --administrator-helper',
      Target: '/etc/sudoers.d/showtrak-client-helper-501',
    },
    {
      Base: LINUX,
      Rule: '#1000 ALL=(root) NOPASSWD: /opt/ShowTrak\\ Client/showtrak-client --no-sandbox --ozone-platform\\=headless --administrator-helper',
      Target: '/etc/sudoers.d/showtrak-client-helper-1000',
    },
  ];
  for (const { Base, Rule, Target } of Cases) {
    const { Facts, Written } = createMachine(Base, sudo());
    const RuleFile = path.join(Base.ProfileDirectory, 'AdministratorHelper.sudoers');
    const ScriptFile = path.join(Base.ProfileDirectory, 'AdministratorHelper-install.sh');

    const Manual = assertProbe(await ProbeHelper(Facts), INSTALLABLE, /^Not installed\./);
    assert.equal(Manual, `sudo sh '${ScriptFile}'`);
    assert.deepEqual(
      Written.map((Entry) => [Entry.File, Entry.Mode]),
      [
        // Only this account reads the rule; only it runs (or changes) the script.
        [RuleFile, 0o600],
        [ScriptFile, 0o700],
      ]
    );

    // The rule: this account, this command, as root, and nothing else.
    const Lines = writtenTo(Written, RuleFile)
      .Contents.split('\n')
      .filter((Line) => Line.length > 0 && !Line.startsWith('# '));
    assert.deepEqual(Lines, [Rule]);

    // The script copies that file to where sudo reads rules for this account,
    // after sudo's own checker has passed it.
    const Script = writtenTo(Written, ScriptFile).Contents;
    const Copy = Script.indexOf(`cp '${RuleFile}' "$T"`);
    const Check = Script.indexOf('-cf "$T"');
    const Move = Script.indexOf(`mv -f "$T" '${Target}'`);
    assert.ok(Copy !== -1 && Check > Copy && Move > Check, Script);
  }
});

test('run from source, the rule names the app folder as well as the program', async () => {
  const { Facts, Calls, Written } = createMachine(
    {
      ...LINUX,
      ExecPath: '/home/op/ShowTrakClient/node_modules/electron/dist/electron',
      AppPath: '/home/op/ShowTrakClient',
    },
    sudo()
  );
  assertProbe(await ProbeHelper(Facts), INSTALLABLE, /^Not installed\./);
  assert.deepEqual(Calls[0].Args.slice(Calls[0].Args.indexOf('--') + 1), [
    '/home/op/ShowTrakClient/node_modules/electron/dist/electron',
    '--no-sandbox',
    '--ozone-platform=headless',
    '/home/op/ShowTrakClient',
    '--administrator-helper',
  ]);
  assert.match(
    Written[0].Contents,
    /^#1000 ALL=\(root\) NOPASSWD: \/home\/op\/ShowTrakClient\/node_modules\/electron\/dist\/electron --no-sandbox --ozone-platform\\=headless \/home\/op\/ShowTrakClient --administrator-helper$/m
  );
});

test('a profile folder with spaces and quotes in its name is quoted for the shell', async () => {
  const Profile = `/Users/o'brien/Library/Application Support/Show "Trak"/Profile`;
  const { Facts, Written } = createMachine({ ...MAC, ProfileDirectory: Profile }, sudo());
  const Quoted = `'/Users/o'\\''brien/Library/Application Support/Show "Trak"/Profile`;

  const Manual = assertProbe(await ProbeHelper(Facts), INSTALLABLE, /^Not installed\./);
  assert.equal(Manual, `sudo sh ${Quoted}/AdministratorHelper-install.sh'`);
  const Script = writtenTo(Written, path.join(Profile, 'AdministratorHelper-install.sh'));
  assert.ok(
    Script.Contents.includes(`cp ${Quoted}/AdministratorHelper.sudoers' "$T"`),
    Script.Contents
  );
});

test('a program a sudo rule cannot name is not installable, and says so', async () => {
  const Unholdable = [
    // Run from source, in a folder with a space in its name: the folder is an
    // argument, and a rule would read it as two.
    { ...LINUX, AppPath: '/home/op/My Code/ShowTrakClient' },
    { ...MAC, AppPath: '/Users/op/My Code/ShowTrakClient' },
    { ...LINUX, ExecPath: '/opt/Show\nTrak/showtrak-client' },
    { ...LINUX, ExecPath: '/opt/ShowTrak/showtrak-client ' },
    { ...LINUX, ExecPath: 'showtrak-client' },
  ];
  for (const Base of Unholdable) {
    const Asking = createMachine(Base, sudo());
    const Manual = assertProbe(
      await ProbeHelper(Asking.Facts),
      NOT_AVAILABLE,
      /a sudo rule cannot hold/
    );
    assert.equal(Manual, null);
    assert.deepEqual(Asking.Written, []);

    // Asked to install it anyway: refused before anything is written or run.
    const Installing = createMachine(Base, sudo());
    const Result = await InstallHelper(Installing.Facts);
    assert.equal(Result.Ok, false);
    assert.match(Result.Error, /a sudo rule cannot hold/);
    assert.deepEqual(Installing.Calls, []);
    assert.deepEqual(Installing.Written, []);
  }
});

test('a profile folder that cannot be written to leaves nothing to install with', async () => {
  const Unwritable = {
    ...MAC,
    WriteFile: () => {
      throw new Error('EACCES: permission denied');
    },
  };
  const Asking = createMachine(Unwritable, sudo());
  const Manual = assertProbe(await ProbeHelper(Asking.Facts), NOT_AVAILABLE, /^Not installed\./);
  assert.equal(Manual, null);

  const Installing = createMachine(Unwritable, sudo());
  assert.deepEqual(await InstallHelper(Installing.Facts), {
    Ok: false,
    Error: 'Could not write the rule to install.',
  });
  assert.deepEqual(Installing.Calls, [], 'nobody is asked to approve nothing');
});

test('sudo is never asked anything in a way that could wait for a password', async () => {
  const Machines = [];
  for (const Base of [MAC, LINUX]) {
    for (const Rights of [{}, { Rule: true }, { Everything: true }]) {
      const Machine = createMachine(Base, sudo(Rights));
      await ProbeHelper(Machine.Facts);
      await InstallHelper(Machine.Facts);
      await RemovalCommand(Machine.Facts);
      Machines.push(Machine);
    }
  }
  let AskedOfSudo = 0;
  for (const { Calls } of Machines) {
    for (const Call of Calls) {
      if (path.posix.basename(Call.File) !== 'sudo') continue;
      AskedOfSudo += 1;
      assert.equal(Call.Args[0], '-n', [Call.File, ...Call.Args].join(' '));
    }
  }
  assert.equal(AskedOfSudo, 12, 'two questions per probe, and none from installing or removing');
});

// --- Which sudo it is -------------------------------------------------------------
// sudo-rs, the sudo of Ubuntu from 25.10, reads a rule with an escaped space in
// the program's path, lists it, and never matches it. Checked against the real
// ones: sudo-rs 0.2.13 matches `?` and not `\ `; sudo 1.9.17 matches both.

const ruleOf = (Machine) => {
  const Rule = Machine.Written.find((Entry) => Entry.File.endsWith('AdministratorHelper.sudoers'));
  return Rule
    ? String(Rule.Contents)
        .split('\n')
        .find((Line) => Line.startsWith('#1000 '))
    : null;
};

test('sudo-rs: a space in the path of the program is written as any one character', async () => {
  for (const Step of [ProbeHelper, InstallHelper]) {
    const Machine = createMachine({ ...LINUX, SudoVersion: 'sudo-rs 0.2.13-0ubuntu1.3\n' }, sudo());
    await Step(Machine.Facts);
    assert.equal(
      ruleOf(Machine),
      '#1000 ALL=(root) NOPASSWD: /opt/ShowTrak?Client/showtrak-client --no-sandbox --ozone-platform\\=headless --administrator-helper',
      Step.name
    );
    assert.deepEqual(Machine.Versions, [SUDO], 'asked once, with --version alone');
  }
});

test('the usual sudo keeps the exact path, the space escaped', async () => {
  for (const Version of ['Sudo version 1.9.17p2\n', '', 'something else entirely\n']) {
    const Machine = createMachine({ ...LINUX, SudoVersion: Version }, sudo());
    await ProbeHelper(Machine.Facts);
    assert.equal(
      ruleOf(Machine),
      '#1000 ALL=(root) NOPASSWD: /opt/ShowTrak\\ Client/showtrak-client --no-sandbox --ozone-platform\\=headless --administrator-helper',
      JSON.stringify(Version)
    );
  }
});

test('sudo is not asked which it is when the path has no space to write', async () => {
  const Machine = createMachine(
    {
      ...LINUX,
      ExecPath: '/usr/lib/showtrak-client/showtrak-client',
      SudoVersion: 'sudo-rs 0.2.13\n',
    },
    sudo()
  );
  await ProbeHelper(Machine.Facts);
  await InstallHelper(Machine.Facts);
  assert.deepEqual(Machine.Versions, []);
  assert.equal(
    ruleOf(Machine),
    '#1000 ALL=(root) NOPASSWD: /usr/lib/showtrak-client/showtrak-client --no-sandbox --ozone-platform\\=headless --administrator-helper'
  );
});

test('an account with everything, or with the rule already, is not asked which sudo it is', async () => {
  for (const Rights of [{ Rule: true }, { Everything: true }]) {
    const Machine = createMachine({ ...LINUX, SudoVersion: 'sudo-rs 0.2.13\n' }, sudo(Rights));
    await ProbeHelper(Machine.Facts);
    assert.deepEqual(Machine.Versions, [], JSON.stringify(Rights));
  }
});

// --- macOS and Linux: installing -------------------------------------------------

test('macOS installs through the system prompt for an administrator', async () => {
  const { Facts, Calls, Written } = createMachine(MAC, program('osascript', { Code: 0 }));
  const ScriptFile = path.join(MAC.ProfileDirectory, 'AdministratorHelper-install.sh');

  assert.deepEqual(await InstallHelper(Facts), { Ok: true, Error: null });
  assert.deepEqual(
    Written.map((Entry) => [Entry.File, Entry.Mode]),
    [
      [path.join(MAC.ProfileDirectory, 'AdministratorHelper.sudoers'), 0o600],
      [ScriptFile, 0o700],
    ]
  );
  assert.deepEqual(Calls, [
    {
      File: '/usr/bin/osascript',
      Args: [
        '-e',
        `do shell script "/bin/sh '${ScriptFile}'" ` +
          'with prompt "ShowTrak Client wants to install its administrator helper." ' +
          'with administrator privileges',
      ],
      // However long somebody takes to find the password.
      TimeoutMs: FIVE_MINUTES,
    },
  ]);
});

test('macOS: a path with quotes in it survives both the shell and AppleScript', async () => {
  const Profile = `/Users/o'brien/Library/Application Support/Show "Trak"/Profile`;
  const { Facts, Calls } = createMachine(
    { ...MAC, ProfileDirectory: Profile },
    program('osascript', { Code: 0 })
  );
  assert.deepEqual(await InstallHelper(Facts), { Ok: true, Error: null });
  assert.equal(
    Calls[0].Args[1],
    'do shell script "/bin/sh ' +
      `'/Users/o'\\\\''brien/Library/Application Support/Show \\"Trak\\"/Profile/AdministratorHelper-install.sh'" ` +
      'with prompt "ShowTrak Client wants to install its administrator helper." ' +
      'with administrator privileges'
  );
});

test('macOS: approval that is not given is said plainly; anything else in the words of the system', async () => {
  const outcome = async (Result) =>
    InstallHelper(createMachine(MAC, program('osascript', Result)).Facts);

  assert.deepEqual(
    await outcome({ Code: 1, Stderr: '0:173: execution error: User canceled. (-128)\n' }),
    { Ok: false, Error: 'Approval was not given.' }
  );
  // The script's own complaint is the last thing said.
  assert.deepEqual(
    await outcome({
      Code: 1,
      Stderr:
        'cp: /etc/sudoers.d/.showtrak-client-helper.612: Read-only file system\n' +
        '0:173: execution error: sudo did not accept the rule. (4)\n',
    }),
    { Ok: false, Error: '0:173: execution error: sudo did not accept the rule. (4)' }
  );
  assert.deepEqual(await outcome({ Code: 1, Stderr: '' }), {
    Ok: false,
    Error: 'The system refused.',
  });
  // Nobody answered before the prompt gave up.
  assert.deepEqual(await outcome({ Code: null, Stderr: '' }), {
    Ok: false,
    Error: 'The system refused.',
  });
});

test('Linux installs through pkexec, wherever the desktop keeps it', async () => {
  const ScriptFile = path.join(LINUX.ProfileDirectory, 'AdministratorHelper-install.sh');
  for (const Pkexec of ['/usr/bin/pkexec', '/bin/pkexec']) {
    const { Facts, Calls, Written } = createMachine(
      { ...LINUX, Existing: [SUDO, Pkexec] },
      program('pkexec', { Code: 0 })
    );
    assert.deepEqual(await InstallHelper(Facts), { Ok: true, Error: null });
    assert.equal(Written.length, 2);
    assert.deepEqual(Calls, [
      { File: Pkexec, Args: ['/bin/sh', ScriptFile], TimeoutMs: FIVE_MINUTES },
    ]);
  }
});

test('Linux: declined, no way to ask, and a script that failed are told apart', async () => {
  const BY_HAND = /no way to ask for approval\. Run the command above as administrator\./;
  const outcome = async (Result, Existing = LINUX.Existing) => {
    const Machine = createMachine({ ...LINUX, Existing }, program('pkexec', Result));
    return { Result: await InstallHelper(Machine.Facts), Calls: Machine.Calls };
  };

  // 126: the prompt was dismissed.
  assert.deepEqual((await outcome({ Code: 126 })).Result, {
    Ok: false,
    Error: 'Approval was not given.',
  });

  // 127: nothing on this desktop could show the prompt.
  const NoAgent = await outcome({ Code: 127, Stderr: 'Error executing command as another user\n' });
  assert.equal(NoAgent.Result.Ok, false);
  assert.match(NoAgent.Result.Error, BY_HAND);

  // No pkexec at all: the same advice, and nothing is run.
  const NoPkexec = await outcome({ Code: 0 }, [SUDO]);
  assert.equal(NoPkexec.Result.Ok, false);
  assert.match(NoPkexec.Result.Error, BY_HAND);
  assert.deepEqual(NoPkexec.Calls, []);

  // The script ran and failed: what it said last.
  assert.deepEqual(
    (await outcome({ Code: 4, Stderr: 'visudo: syntax error\nsudo did not accept the rule.\n' }))
      .Result,
    { Ok: false, Error: 'sudo did not accept the rule.' }
  );
  assert.deepEqual((await outcome({ Code: 1 })).Result, {
    Ok: false,
    Error: 'The system refused.',
  });
});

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

// --- Removing --------------------------------------------------------------------

test("removing on macOS and Linux deletes this account's rule and nothing else", async () => {
  for (const Base of [MAC, LINUX]) {
    const { Facts, Calls, Written } = createMachine(Base, sudo({ Rule: true }));
    assert.deepEqual(await RemovalCommand(Facts), {
      File: '/bin/sh',
      Args: ['-c', `set -e\nrm -f '/etc/sudoers.d/showtrak-client-helper-${Base.Uid}'\n`],
    });
    // Only the words: the helper is what runs them.
    assert.deepEqual(Calls, []);
    assert.deepEqual(Written, []);
  }
  assert.equal(await RemovalCommand(createMachine({ ...LINUX, Uid: null }).Facts), null);
});

test("removing on Windows deletes this account's task, by the name it was looked up under", async () => {
  const { Facts, Calls } = createMachine(WINDOWS, windows({ Tasks: { '/query': NO_SUCH_TASK } }));
  await ProbeHelper(Facts);
  const Queried = Calls.find((Call) => Call.Args[0] === '/query').Args[2];

  assert.deepEqual(await RemovalCommand(Facts), {
    File: SCHTASKS,
    Args: ['/delete', '/tn', Queried, '/f'],
  });
  assert.ok(
    Calls.every((Call) => Call.Args[0] !== '/delete'),
    'only the words: nothing was deleted from here'
  );

  // No account, no task of its own to name.
  assert.equal(await RemovalCommand(createMachine(WINDOWS, windows({ Who: '' })).Facts), null);
});

// --- The command, the note and the task's name -------------------------------------

test('the note for the helper is kept in the profile folder', () => {
  for (const Base of [MAC, LINUX, WINDOWS]) {
    assert.equal(
      RendezvousFileFor(createMachine(Base).Facts),
      path.join(Base.ProfileDirectory, 'AdministratorHelper.json')
    );
  }
});

test('the helper is this app with one more flag, and what each system needs besides', () => {
  assert.deepEqual(CommandFor(createMachine(MAC).Facts), {
    File: MAC.ExecPath,
    Args: ['--administrator-helper'],
  });
  assert.deepEqual(CommandFor(createMachine({ ...MAC, AppPath: '/Users/op/Client' }).Facts), {
    File: MAC.ExecPath,
    Args: ['/Users/op/Client', '--administrator-helper'],
  });
  assert.deepEqual(CommandFor(createMachine(LINUX).Facts), {
    File: LINUX.ExecPath,
    Args: ['--no-sandbox', '--ozone-platform=headless', '--administrator-helper'],
  });

  // Windows: the program that outlives an update, told where the note is.
  const Installed = createMachine(WINDOWS).Facts;
  assert.deepEqual(CommandFor(Installed), {
    File: WINDOWS_STUB,
    Args: ['--administrator-helper', `--rendezvous=${RendezvousFileFor(Installed)}`],
  });
  // No such program beside the version folders (run from source, say): itself.
  const FromSource = createMachine({
    ...WINDOWS,
    ExecPath: 'C:\\Code\\Client\\node_modules\\electron\\dist\\electron.exe',
    AppPath: 'C:\\Code\\Client',
    Existing: [],
  }).Facts;
  assert.deepEqual(CommandFor(FromSource), {
    File: 'C:\\Code\\Client\\node_modules\\electron\\dist\\electron.exe',
    Args: [
      'C:\\Code\\Client',
      '--administrator-helper',
      `--rendezvous=${RendezvousFileFor(FromSource)}`,
    ],
  });
  assert.equal(
    CommandFor(createMachine({ ...WINDOWS, Existing: [] }).Facts).File,
    WINDOWS.ExecPath
  );
});

test('the task is named for the account, and for where this copy of the client keeps its files', () => {
  const nameFor = (ProfileDirectory, Name = 'op') =>
    TaskNameOf(createMachine({ ...WINDOWS, ProfileDirectory }).Facts, { Name });

  const Name = nameFor('D:\\Show Data\\ShowTrakClient\\Profile');
  assert.match(Name, /^ShowTrak\\Client Administrator Helper \(op\) [0-9a-f]{8}$/);
  // The same folder is the same task, however its name is typed.
  assert.equal(nameFor('d:\\show data\\showtrakclient\\PROFILE'), Name);
  // A second copy pointed at another folder has a task of its own.
  assert.notEqual(nameFor('E:\\Test\\ShowTrakClient\\Profile'), Name);
  // And so does another account.
  assert.match(
    nameFor('D:\\Show Data\\ShowTrakClient\\Profile', 'stage manager'),
    /^ShowTrak\\Client Administrator Helper \(stage manager\) [0-9a-f]{8}$/
  );
});

test(
  'the task of a client that keeps its files in the usual place has the plain name',
  {
    // `path.join` builds the note's path the way the machine running this does,
    // so it only comes out as the Windows default when that machine is Windows.
    skip: path.sep === '\\' ? false : 'needs Windows paths: path.join only builds them on Windows',
  },
  () => {
    const { Facts } = createMachine({
      ...WINDOWS,
      ProfileDirectory: 'C:\\Users\\op\\AppData\\Roaming\\ShowTrakClient\\Profile',
    });
    assert.equal(TaskNameOf(Facts, { Name: 'op' }), 'ShowTrak\\Client Administrator Helper (op)');
  }
);

// --- The real machine ------------------------------------------------------------

test('a program is run to its end and never throws, whatever becomes of it', async () => {
  const node = (Script, TimeoutMs) => Run(process.execPath, ['-e', Script], TimeoutMs);

  assert.deepEqual(await node('process.stdout.write("out"); process.stderr.write("err");'), {
    Code: 0,
    Stdout: 'out',
    Stderr: 'err',
  });
  assert.deepEqual(await node('process.stderr.write("no"); process.exitCode = 3;'), {
    Code: 3,
    Stdout: '',
    Stderr: 'no',
  });
  // Stopped for taking too long, or never started: no code at all.
  assert.equal((await node('setInterval(() => {}, 1000);', 50)).Code, null);
  const Missing = await Run(path.join(os.tmpdir(), 'showtrak-no-such-program'), []);
  assert.equal(Missing.Code, null);
});

test('the real machine writes a file with the mode asked for, even over an older one', (t) => {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-elevation-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const Facts = RealFacts({
    ExecPath: '/somewhere/showtrak-client',
    AppPath: null,
    ProfileDirectory: path.join(Dir, 'Profile'),
    HomeDirectory: Dir,
  });
  assert.equal(Facts.Platform, process.platform);
  assert.equal(Facts.Uid, typeof process.getuid === 'function' ? process.getuid() : null);
  assert.equal(Facts.ExecPath, '/somewhere/showtrak-client');

  // The folder does not exist yet.
  const File = path.join(Dir, 'Profile', 'AdministratorHelper-install.sh');
  assert.equal(Facts.Exists(File), false);
  Facts.WriteFile(File, 'first\n', 0o644);
  Facts.WriteFile(File, 'second\n', 0o700);
  assert.equal(Facts.Exists(File), true);
  assert.equal(fs.readFileSync(File, 'utf8'), 'second\n');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(File).mode & 0o777, 0o700);
    const Rule = path.join(Dir, 'Profile', 'AdministratorHelper.sudoers');
    Facts.WriteFile(Rule, 'rule\n', 0o600);
    assert.equal(fs.statSync(Rule).mode & 0o777, 0o600);
  }
  // No mode: whatever the system gives a new file.
  Facts.WriteFile(path.join(Dir, 'Profile', 'task.xml'), Buffer.from([0xff, 0xfe]));
  assert.deepEqual([...fs.readFileSync(path.join(Dir, 'Profile', 'task.xml'))], [0xff, 0xfe]);
});
