const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Elevation/system.ts: what the system is asked about the
// administrator helper (can it be started with administrator rights?), what is
// written and run to install it, and what removes it. Every program goes
// through a fake `Run` that answers from a table
// (test/helpers/elevation-system-machine.js), so nothing here reaches sudo,
// Task Scheduler, osascript, pkexec or PowerShell.
//
// This file: macOS and Linux, asked about the helper, which sudo it is, and
// installing it. Windows has elevation-system-windows.test.js; removing, the
// helper's command line and the real machine have elevation-system-commands.

const { FindSudo, InstallHelper, ListsHelperRule, ProbeHelper, RemovalCommand } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'system.js')
);
const {
  FIVE_MINUTES,
  INSTALLABLE,
  INSTALLED,
  LINUX,
  MAC,
  NOT_AVAILABLE,
  SUDO,
  argumentsOf,
  assertProbe,
  createMachine,
  listedAs,
  program,
  sudo,
  writtenTo,
} = require('./helpers/elevation-system-machine');

// The Mac and the Linux machine here are described from whatever machine runs
// the tests, and the product names their files with the path rules of the
// machine it runs on (path.join). On Windows the slashes of such a name
// therefore come out as backslashes, which AppleScript then writes twice.
// These spell the path in an expected command the same way; on macOS and Linux
// they change nothing.
const asJoinedHere = (File) => File.replaceAll('/', path.sep);
const asJoinedHereInAppleScript = (File) => File.replaceAll('/', path.sep === '\\' ? '\\\\' : '/');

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
    ['/run/wrappers/bin/sudo', '/run/wrappers/bin/sudo', '/run/wrappers/bin/sudo']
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
  // flag that makes it the helper. Then about everything, and which rules there
  // are.
  // Both as if no password had been typed lately (-k): sudo lets somebody who
  // just used it in a terminal through for a few minutes, and that must not
  // read as a rule that needs none.
  assert.deepEqual(argumentsOf(Mac.Calls), [
    [SUDO, '-n', '-k', '-l', '--', MAC.ExecPath, '--administrator-helper'],
    [SUDO, '-n', '-k', 'true'],
    [SUDO, '-n', '-k', '-l'],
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

// An administrator's account may run anything with its password. Once it has any
// rule that needs none, `sudo -n -l` stops asking for one, and says of every
// command that it is allowed.
test('a rule for something else is not the helper installed: it can be installed', async () => {
  const Others = {
    'another program': '/usr/bin/pmset',
    'this helper, from where the client was before':
      '/Users/tk/Downloads/ShowTrak\\ Client.app/Contents/MacOS/showtrak-client --administrator-helper',
    'the client itself, but not as the helper': `${MAC.ExecPath.replaceAll(' ', '\\ ')} ""`,
    'a path that only starts the same': `${MAC.ExecPath.replaceAll(' ', '\\ ')}-old --administrator-helper`,
  };
  for (const [What, Rule] of Object.entries(Others)) {
    for (const Base of [MAC, LINUX]) {
      const { Facts, Written } = createMachine(Base, sudo({ Listing: listedAs(Rule) }));
      const Manual = assertProbe(await ProbeHelper(Facts), INSTALLABLE, /^Not installed\./);
      assert.match(Manual, /^sudo sh /, What);
      assert.ok(Written.length > 0, What);
    }
  }
  // Allowed with a password, by an account no rule lets in without one.
  const Asked = createMachine(MAC, sudo({ Listing: '    (ALL) ALL\n' }));
  assertProbe(await ProbeHelper(Asked.Facts), INSTALLABLE, /^Not installed\./);
});

test('a sudo that will not list its rules leaves only whether the command is allowed', async () => {
  const Answer = sudo({ Rule: true });
  const { Facts } = createMachine(MAC, (File, Args) =>
    Args.at(-1) === '-l' ? { Code: 1, Stderr: 'sudo: not allowed to list\n' } : Answer(File, Args)
  );
  assertProbe(await ProbeHelper(Facts), INSTALLED, /^Installed\./);
});

// As the real ones print it to a program: sudo 1.9.17 (macOS 15) and sudo-rs
// 0.2.13 (Ubuntu 26.04).
test('the rule is found in what sudo lists, however it is written and broken over lines', () => {
  const Command = {
    File: '/private/tmp/st-helper/app/ShowTrak Client.app/Contents/MacOS/showtrak-client',
    Args: ['--administrator-helper'],
  };
  const Head =
    'Matching Defaults entries for tk on studio:\n    env_reset, !log_allowed\n\nUser tk may run the following commands on studio:\n    (ALL) ALL\n';
  const Path = '/private/tmp/st-helper/app/ShowTrak';
  const Listings = [
    `    (root) NOPASSWD: ${Path}\\ Client.app/Contents/MacOS/showtrak-client --administrator-helper\n`,
    `    (root) NOPASSWD: ${Path}\\\n        Client.app/Contents/MacOS/showtrak-client --administrator-helper\n`,
    `    (root) NOPASSWD: ${Path}\\\n        Client.app/Contents/MacOS/showtrak-client\n        --administrator-helper\n`,
    `    (root) NOPASSWD: ${Path}?Client.app/Contents/MacOS/showtrak-client --administrator-helper\n`,
    `    (root) NOPASSWD: /usr/bin/pmset, ${Path}\\ Client.app/Contents/MacOS/showtrak-client --administrator-helper\n`,
  ];
  for (const Listing of Listings)
    assert.equal(ListsHelperRule(Head + Listing, Command), true, Listing);
  assert.equal(ListsHelperRule(Head, Command), false);
  assert.equal(ListsHelperRule('', Command), false);
  // The same command, but with a password.
  assert.equal(ListsHelperRule(Head + Listings[0].replace('NOPASSWD: ', ''), Command), false);
  // A comma belongs to the path when it has a backslash before it.
  const Comma = { File: '/opt/a,b/showtrak-client', Args: ['--administrator-helper'] };
  const Rule = '/opt/a\\,b/showtrak-client --administrator-helper';
  assert.equal(ListsHelperRule(listedAs(Rule), Comma), true);
});

test('a rule somebody wrote themselves counts for what sudo makes of it', () => {
  const Command = {
    File: '/opt/ShowTrak Client/showtrak-client',
    Args: ['--no-sandbox', '--administrator-helper'],
  };
  const File = '/opt/ShowTrak\\ Client/showtrak-client';
  const Exact = `${File} --no-sandbox --administrator-helper`;
  const Free = [
    // Without arguments, or with a wildcard for them, any are allowed.
    `(root) NOPASSWD: ${File}`,
    `(root) NOPASSWD: ${File} *`,
    `(root) NOPASSWD: /opt/*/showtrak-client --no-sandbox *`,
    `(ALL : ALL) NOPASSWD: ${Exact}`,
    `(www-data, root : adm) NOPASSWD: ${Exact}`,
    `(root) SETENV: NOPASSWD: ${Exact}`,
    `(root) NOPASSWD: SETENV: ${Exact}`,
    // A tag holds for the rest of the line, until another.
    `(root) NOPASSWD: /usr/bin/pmset, ${Exact}`,
    `(root) NOPASSWD: /usr/bin/pmset, PASSWD: /usr/bin/id, NOPASSWD: ${Exact}`,
    // The last rule for the command decides.
    `(ALL) ALL\n    (root) NOPASSWD: ${Exact}`,
    `(root) PASSWD: ${Exact}\n    (root) NOPASSWD: ${Exact}`,
  ];
  const NotFree = [
    `(root) NOPASSWD: ${Exact}\n    (ALL) ALL`,
    `(root) NOPASSWD: ${Exact}\n    (root) PASSWD: ${File}`,
    `(root) NOPASSWD: ${File}, !${Exact}`,
    `(root) NOPASSWD: /usr/bin/pmset, PASSWD: ${Exact}`,
    `(www-data) NOPASSWD: ${Exact}`,
    `(ALL, !root) NOPASSWD: ${Exact}`,
    `(root) NOPASSWD: ${File} ""`,
    `(root) NOPASSWD: ${File} --administrator-helper`,
    // In a path, a wildcard stands for part of one name.
    `(root) NOPASSWD: /opt/*`,
  ];
  for (const Rule of Free) assert.equal(ListsHelperRule(`    ${Rule}\n`, Command), true, Rule);
  for (const Rule of NotFree) assert.equal(ListsHelperRule(`    ${Rule}\n`, Command), false, Rule);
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
  const Quoted = (Name) =>
    asJoinedHere(`'/Users/o'\\''brien/Library/Application Support/Show "Trak"/Profile/${Name}'`);

  const Manual = assertProbe(await ProbeHelper(Facts), INSTALLABLE, /^Not installed\./);
  assert.equal(Manual, `sudo sh ${Quoted('AdministratorHelper-install.sh')}`);
  const Script = writtenTo(Written, path.join(Profile, 'AdministratorHelper-install.sh'));
  assert.ok(
    Script.Contents.includes(`cp ${Quoted('AdministratorHelper.sudoers')} "$T"`),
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
  assert.equal(AskedOfSudo, 18, 'three questions per probe, and none from installing or removing');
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
        `do shell script "/bin/sh '${asJoinedHereInAppleScript(
          `${MAC.ProfileDirectory}/AdministratorHelper-install.sh`
        )}'" ` +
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
      `'${asJoinedHereInAppleScript(
        `/Users/o'\\\\''brien/Library/Application Support/Show \\"Trak\\"/Profile/AdministratorHelper-install.sh`
      )}'" ` +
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
  const BY_HAND = /no way to ask for approval\. Run the command below as administrator instead\./;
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
