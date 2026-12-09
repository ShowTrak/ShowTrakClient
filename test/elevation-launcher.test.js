const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Elevation/launcher.ts: the command line that is the
// administrator helper on each system, and the text that lets the system start
// it with administrator rights - the sudo rule and the scripts that install
// and remove it (macOS, Linux), the scheduled task (Windows) - with the
// parsers that read the system's answers back. Nothing is run.

const {
  AppleScriptQuote,
  HelperCommandFor,
  InstallScript,
  IsSafeForSudoers,
  IsSudoRs,
  ParseIsAdministrator,
  ParseTaskXml,
  AccountLabel,
  ParseWhoAmI,
  QuoteWindowsArgument,
  RemoveScript,
  StablePathFor,
  SUDOERS_FOLDER,
  SUDO_CANDIDATES,
  SudoersFileFor,
  SudoersRule,
  TaskMatches,
  TaskNameFor,
  TaskXml,
} = require(path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'launcher.js'));
const { IsHelperLaunch, RendezvousPathFrom } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'wire.js')
);

const FLAG = '--administrator-helper';

const MAC_APP = '/Applications/ShowTrak Client.app/Contents/MacOS/ShowTrak Client';
const LINUX_APP = '/opt/ShowTrak Client/showtrak-client';
const SQUIRREL_APP =
  'C:\\Users\\op\\AppData\\Local\\ShowTrakClient\\app-3.32.0\\ShowTrakClient.exe';
const SQUIRREL_STUB = 'C:\\Users\\op\\AppData\\Local\\ShowTrakClient\\ShowTrakClient.exe';
const NOTE = 'C:\\Users\\op\\AppData\\Roaming\\ShowTrakClient\\Profile\\AdministratorHelper.json';
const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';

const command = (overrides) =>
  HelperCommandFor({
    Platform: 'linux',
    ExecPath: LINUX_APP,
    AppPath: null,
    RendezvousFile: null,
    Exists: () => false,
    ...overrides,
  });
// A machine with just these files on it.
const having = (...Files) => ({ Exists: (File) => Files.includes(File) });
// The line of a sudo rule that is the rule: everything after "NOPASSWD: ".
const ruleOf = (Uid, Command) =>
  SudoersRule(Uid, Command)
    .split('\n')
    .find((Line) => Line.includes('NOPASSWD'));
const allowedBy = (Command) => ruleOf(501, Command).split('NOPASSWD: ')[1];

// What sh makes of a word written only in single quotes and \' - the one way
// of quoting where nothing inside means anything. Fails for any other word, so
// a path that reached the script unquoted, or half quoted, is caught.
function unquote(Word) {
  assert.match(Word, /^(?:'[^']*'|\\')+$/, `not quoted for sh: ${Word}`);
  return Word.replace(/'([^']*)'|\\'/g, (All, Inside) => (All === "\\'" ? "'" : Inside));
}

// A Windows program's reading of its command line (the C runtime's rules):
// backslashes are themselves unless a quote follows; 2n of them and a quote
// are n and a quote that opens or closes, 2n+1 are n and a quote to keep.
function windowsArgv(Line) {
  const Args = [];
  let Current = null;
  let Quoted = false;
  let Index = 0;
  while (Index < Line.length) {
    const Character = Line[Index];
    if (Character === '\\') {
      let Count = 0;
      while (Line[Index] === '\\') {
        Count += 1;
        Index += 1;
      }
      if (Line[Index] === '"') {
        Current = (Current ?? '') + '\\'.repeat(Math.floor(Count / 2));
        if (Count % 2 === 1) {
          Current += '"';
          Index += 1;
        }
      } else {
        Current = (Current ?? '') + '\\'.repeat(Count);
      }
    } else if (Character === '"') {
      Quoted = !Quoted;
      Current = Current ?? '';
      Index += 1;
    } else if (!Quoted && (Character === ' ' || Character === '\t')) {
      if (Current !== null) Args.push(Current);
      Current = null;
      Index += 1;
    } else {
      Current = (Current ?? '') + Character;
      Index += 1;
    }
  }
  if (Current !== null) Args.push(Current);
  return Args;
}

// --- The helper's command line ------------------------------------------------

test('an installed macOS app is its own helper, with one flag added', () => {
  assert.deepEqual(command({ Platform: 'darwin', ExecPath: MAC_APP }), {
    File: MAC_APP,
    Args: [FLAG],
  });
});

test('run from source, the app folder comes before the flag', () => {
  const Electron =
    '/src/ShowTrakClient/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
  assert.deepEqual(
    command({ Platform: 'darwin', ExecPath: Electron, AppPath: '/src/ShowTrakClient' }),
    { File: Electron, Args: ['/src/ShowTrakClient', FLAG] }
  );
});

test('Linux starts the helper with no sandbox and no display, installed or from source', () => {
  // Chromium will not start as root with its sandbox on, and root has no display.
  assert.deepEqual(command({}), {
    File: LINUX_APP,
    Args: ['--no-sandbox', '--ozone-platform=headless', FLAG],
  });
  assert.deepEqual(
    command({
      ExecPath: '/src/ShowTrakClient/node_modules/electron/dist/electron',
      AppPath: '/src/ShowTrakClient',
    }),
    {
      File: '/src/ShowTrakClient/node_modules/electron/dist/electron',
      Args: ['--no-sandbox', '--ozone-platform=headless', '/src/ShowTrakClient', FLAG],
    }
  );
});

test('macOS and Linux name no rendezvous file: theirs arrives on standard input', () => {
  for (const Platform of ['darwin', 'linux']) {
    const Command = command({ Platform, RendezvousFile: '/tmp/note.json' });
    assert.equal(RendezvousPathFrom(Command.Args), null, Platform);
    assert.equal(Command.Args.at(-1), FLAG, Platform);
  }
});

test('Windows names the note the helper is to read, after the flag', () => {
  const Exec = 'C:\\Program Files\\ShowTrak Client\\ShowTrakClient.exe';
  assert.deepEqual(command({ Platform: 'win32', ExecPath: Exec, RendezvousFile: NOTE }), {
    File: Exec,
    Args: [FLAG, `--rendezvous=${NOTE}`],
  });
  // From source.
  const Electron = 'C:\\src\\ShowTrakClient\\node_modules\\electron\\dist\\electron.exe';
  assert.deepEqual(
    command({
      Platform: 'win32',
      ExecPath: Electron,
      AppPath: 'C:\\src\\ShowTrakClient',
      RendezvousFile: NOTE,
    }),
    { File: Electron, Args: ['C:\\src\\ShowTrakClient', FLAG, `--rendezvous=${NOTE}`] }
  );
  // No note to name: nothing made up.
  assert.deepEqual(command({ Platform: 'win32', ExecPath: Exec }), { File: Exec, Args: [FLAG] });
});

test('Windows names the program that is still there after an update', () => {
  const Command = command({
    Platform: 'win32',
    ExecPath: SQUIRREL_APP,
    RendezvousFile: NOTE,
    ...having(SQUIRREL_STUB),
  });
  assert.equal(Command.File, SQUIRREL_STUB);
  assert.deepEqual(Command.Args, [FLAG, `--rendezvous=${NOTE}`]);
});

test('only Windows goes looking for another program to name', () => {
  for (const Platform of ['darwin', 'linux']) {
    const ExecPath = '/opt/ShowTrak/app-3.32.0/showtrak-client';
    assert.equal(command({ Platform, ExecPath, Exists: () => true }).File, ExecPath, Platform);
  }
});

test('every command line made here is recognised by the helper as its own', () => {
  for (const Options of [
    { Platform: 'darwin', ExecPath: MAC_APP },
    { Platform: 'darwin', ExecPath: MAC_APP, AppPath: '/src/ShowTrakClient' },
    { Platform: 'linux' },
    { Platform: 'linux', AppPath: '/src/ShowTrakClient' },
    { Platform: 'win32', ExecPath: SQUIRREL_APP, RendezvousFile: NOTE },
    { Platform: 'win32', ExecPath: SQUIRREL_APP, AppPath: 'C:\\src', RendezvousFile: NOTE },
  ]) {
    const Command = command(Options);
    assert.equal(IsHelperLaunch([Command.File, ...Command.Args]), true, JSON.stringify(Options));
    assert.equal(
      RendezvousPathFrom([Command.File, ...Command.Args]),
      Options.Platform === 'win32' ? NOTE : null,
      JSON.stringify(Options)
    );
  }
});

// --- Windows: the program beside the versions ---------------------------------

test('a program in a version folder is named by the one beside the versions', () => {
  assert.equal(StablePathFor(SQUIRREL_APP, having(SQUIRREL_STUB).Exists), SQUIRREL_STUB);
  // Whatever way the folder is capitalised, and whatever the version.
  assert.equal(
    StablePathFor('D:\\Apps\\ShowTrak\\APP-10.0.0-beta.2\\Client.exe', () => true),
    'D:\\Apps\\ShowTrak\\Client.exe'
  );
});

test('with nothing beside the versions, the program is named as it is', () => {
  assert.equal(
    StablePathFor(SQUIRREL_APP, () => false),
    SQUIRREL_APP
  );
  // Something else is there, but not this program.
  assert.equal(
    StablePathFor(
      SQUIRREL_APP,
      having('C:\\Users\\op\\AppData\\Local\\ShowTrakClient\\Update.exe').Exists
    ),
    SQUIRREL_APP
  );
});

test('a program that is not in a version folder is named as it is', () => {
  for (const ExecPath of [
    'C:\\Program Files\\ShowTrak Client\\ShowTrakClient.exe',
    'C:\\src\\ShowTrakClient\\node_modules\\electron\\dist\\electron.exe',
    // Looks alike, and is no version.
    'C:\\Tools\\app-data\\ShowTrakClient.exe',
    'C:\\Tools\\my-app-1.2.3\\ShowTrakClient.exe',
  ]) {
    assert.equal(
      StablePathFor(ExecPath, () => true),
      ExecPath,
      ExecPath
    );
  }
});

// --- macOS and Linux: the sudo rule ---------------------------------------------

test('sudo is looked for in fixed places, never on PATH', () => {
  assert.ok(SUDO_CANDIDATES.length > 0);
  for (const File of SUDO_CANDIDATES) {
    assert.equal(path.posix.isAbsolute(File), true, File);
    assert.equal(path.posix.basename(File), 'sudo', File);
  }
  assert.equal(SUDO_CANDIDATES[0], '/usr/bin/sudo');
});

test('the commands this app really has can be written into a rule', () => {
  for (const Command of [
    command({ Platform: 'darwin', ExecPath: MAC_APP }),
    command({ Platform: 'linux', ExecPath: LINUX_APP }),
    command({ Platform: 'linux', ExecPath: '/usr/bin/showtrak-client' }),
    command({
      Platform: 'linux',
      ExecPath: '/home/op/src/ShowTrakClient/node_modules/electron/dist/electron',
      AppPath: '/home/op/src/ShowTrakClient',
    }),
  ]) {
    assert.equal(IsSafeForSudoers(Command), true, JSON.stringify(Command));
  }
});

test('a command a rule could not hold on one line is refused', () => {
  for (const File of [
    '/opt/ShowTrak\n/showtrak-client',
    '/opt/ShowTrak/showtrak-client\n',
    '/opt/ShowTrak/showtrak-client\nALL ALL=(ALL) NOPASSWD: ALL',
    '/opt/ShowTrak\r/showtrak-client',
    '/opt/ShowTrak\0/showtrak-client',
  ]) {
    assert.equal(IsSafeForSudoers({ File, Args: [FLAG] }), false, JSON.stringify(File));
  }
  for (const Argument of ['/src/app\n', '/src\n/app', '/src\r/app', '/src\0/app']) {
    assert.equal(
      IsSafeForSudoers({ File: LINUX_APP, Args: [Argument, FLAG] }),
      false,
      JSON.stringify(Argument)
    );
  }
});

test('a program that is not named by its full path is refused', () => {
  for (const File of [
    '',
    'showtrak-client',
    './showtrak-client',
    '../ShowTrak/showtrak-client',
    'opt/ShowTrak/showtrak-client',
    '~/ShowTrak/showtrak-client',
    'C:\\Program Files\\ShowTrak Client\\ShowTrakClient.exe',
    ' /opt/ShowTrak/showtrak-client',
    '/opt/ShowTrak/showtrak-client ',
  ]) {
    assert.equal(IsSafeForSudoers({ File, Args: [FLAG] }), false, JSON.stringify(File));
  }
});

test('an argument sudo would read as two, or as none, is refused', () => {
  for (const Argument of ['/home/op/My Code/ShowTrakClient', 'a b', 'a\tb', ' a', 'a ', '']) {
    assert.equal(
      IsSafeForSudoers({ File: LINUX_APP, Args: [Argument, FLAG] }),
      false,
      JSON.stringify(Argument)
    );
  }
  // From source, in a folder with a space in its name: the folder is an argument.
  assert.equal(
    IsSafeForSudoers(
      command({
        Platform: 'darwin',
        ExecPath: '/Users/op/My Code/ShowTrakClient/node_modules/electron/dist/Electron',
        AppPath: '/Users/op/My Code/ShowTrakClient',
      })
    ),
    false
  );
});

test('the rule gives one account, by number, one command as root with no password', () => {
  const Rule = SudoersRule(501, { File: '/usr/bin/showtrak-client', Args: [FLAG] });
  assert.equal(Rule.endsWith('\n'), true, 'sudo wants the last line ended');
  assert.equal(Rule.includes('\r'), false);
  const Lines = Rule.split('\n').filter((Line) => Line.length > 0);
  assert.equal(Lines.at(-1), `#501 ALL=(root) NOPASSWD: /usr/bin/showtrak-client ${FLAG}`);
  // Everything above it is a comment, saying what the file is and how to undo it.
  for (const Line of Lines.slice(0, -1)) assert.match(Line, /^# /);
  assert.match(Rule, /ShowTrak Client/);
  assert.match(Rule, /Delete this file/);
  // Another account gets a rule of its own.
  assert.match(ruleOf(1000, { File: '/usr/bin/showtrak-client', Args: [FLAG] }), /^#1000 ALL=/);
});

test('spaces in the program path are escaped, so sudo reads one path', () => {
  assert.equal(
    allowedBy({ File: MAC_APP, Args: [FLAG] }),
    `/Applications/ShowTrak\\ Client.app/Contents/MacOS/ShowTrak\\ Client ${FLAG}`
  );
  assert.equal(
    allowedBy(command({ Platform: 'linux', ExecPath: LINUX_APP })),
    `/opt/ShowTrak\\ Client/showtrak-client --no-sandbox --ozone-platform\\=headless ${FLAG}`
  );
});

test('what sudo gives a meaning to in a path is escaped', () => {
  assert.equal(
    allowedBy({ File: '/opt/Show, Trak: v1=2 #3/client', Args: [FLAG] }),
    `/opt/Show\\,\\ Trak\\:\\ v1\\=2\\ \\#3/client ${FLAG}`
  );
});

test('what sudo gives a meaning to in an argument is escaped', () => {
  assert.equal(
    allowedBy({
      File: '/usr/bin/showtrak-client',
      Args: ['/src/a,b:c=d#e', '/src/x@y%z+w~v(1)', FLAG],
    }),
    `/usr/bin/showtrak-client /src/a\\,b\\:c\\=d\\#e /src/x@y%z+w~v(1) ${FLAG}`
  );
});

test('a quote, a bang and the like in the path are written as they are', () => {
  // Checked against sudo 1.9.17 and sudo-rs 0.2.13: escaped, the rule does not
  // parse ("expected a fully-qualified path name"); as they are, it matches.
  assert.equal(
    allowedBy({ File: `/home/op/Tom's "big" (2) apps!/client`, Args: [FLAG] }),
    `/home/op/Tom's\\ "big"\\ (2)\\ apps!/client ${FLAG}`
  );
  for (const File of ['/opt/a&b/client', '/opt/a;b/client', '/opt/a$b/client', '/opt/ünï/client']) {
    assert.equal(IsSafeForSudoers({ File, Args: [FLAG] }), true, File);
    assert.equal(allowedBy({ File, Args: [FLAG] }), `${File} ${FLAG}`);
  }
});

test('a path with a wildcard or a backslash in it is not one a rule can name exactly', () => {
  // In a command's path sudo reads * ? [ ] as wildcards and has no way to say
  // "this very character"; a backslash is only ever an escape. A rule for one
  // would either not parse or let in more than this one program.
  for (const File of [
    '/opt/Show*Trak/client',
    '/opt/what?/client',
    '/opt/[beta]/client',
    '/opt/a]b/client',
    '/opt/back\\slash/client',
  ]) {
    assert.equal(IsSafeForSudoers({ File, Args: [FLAG] }), false, File);
    assert.throws(() => SudoersRule(1000, { File, Args: [FLAG] }), /cannot be written/, File);
  }
});

test('an argument with anything sudo would not take as plain text is refused', () => {
  // Unescaped, "*" in a rule would let any argument through; "^...$" is a
  // regular expression; an escaped quote does not parse.
  for (const Argument of [
    '/src/*',
    '/src/a?',
    '/src/[x]',
    '/src/a\\b',
    '/src/a!',
    "/src/it's",
    '/src/"q"',
    '^/src/.*$',
    '/src/$HOME',
  ]) {
    assert.equal(
      IsSafeForSudoers({ File: '/usr/bin/showtrak-client', Args: [Argument, FLAG] }),
      false,
      Argument
    );
    assert.throws(
      () => SudoersRule(1000, { File: '/usr/bin/showtrak-client', Args: [Argument, FLAG] }),
      /cannot be written/,
      Argument
    );
  }
});

test("the rule's file is this account's alone, with a name sudo will read", () => {
  assert.equal(SUDOERS_FOLDER, '/etc/sudoers.d');
  assert.equal(SudoersFileFor(501), '/etc/sudoers.d/showtrak-client-helper-501');
  assert.notEqual(SudoersFileFor(501), SudoersFileFor(502));
  for (const Uid of [0, 501, 1000, 65534]) {
    const Name = path.posix.basename(SudoersFileFor(Uid));
    // sudo passes over any file with a dot in its name, or ending in "~".
    assert.doesNotMatch(Name, /[.~]/, Name);
    assert.equal(path.posix.dirname(SudoersFileFor(Uid)), SUDOERS_FOLDER);
  }
});

// --- macOS and Linux: installing and removing the rule ---------------------------

test('the install script has sudo check the rule before it is moved into place', () => {
  const Lines = InstallScript('/home/op/.config/ShowTrakClient/rule', 1000).split('\n');
  assert.equal(Lines[0], 'set -e', 'any step failing stops it');

  const Copy = Lines.findIndex((Line) => Line.startsWith('cp '));
  const Owner = Lines.findIndex((Line) => Line.startsWith('chown '));
  const Mode = Lines.findIndex((Line) => Line.startsWith('chmod '));
  const Check = Lines.findIndex((Line) => /"\$V" -cf "\$T"/.test(Line));
  const Move = Lines.findIndex((Line) => Line.startsWith('mv '));
  for (const Index of [Copy, Owner, Mode, Check, Move]) assert.notEqual(Index, -1);
  assert.ok(Copy < Owner && Owner < Check, 'owned by root before it is trusted');
  assert.ok(Copy < Mode && Mode < Check, 'closed to everyone else before it is trusted');
  assert.ok(Check < Move, 'checked before it is where sudo reads it');
  assert.equal(Lines[Owner], 'chown 0:0 "$T"');
  assert.equal(Lines[Mode], 'chmod 0440 "$T"');

  // It is visudo doing the checking, found by its full path.
  assert.match(Lines.join('\n'), /for P in (?:\/\S+\/visudo ?)+;/);
  // A rule sudo does not accept is thrown away, and the script fails.
  assert.match(Lines[Check], /rm -f "\$T"/);
  assert.match(Lines[Check], /exit [1-9]/);
  // So is one nothing could check: it is never put in place on trust. A rule
  // sudo cannot read can stop sudo working for everybody on the machine.
  const NoChecker = Lines.findIndex((Line) => Line.startsWith('if [ -z "$V" ]'));
  assert.notEqual(NoChecker, -1);
  assert.ok(NoChecker < Check && NoChecker < Move);
  assert.match(Lines[NoChecker], /rm -f "\$T"/);
  assert.match(Lines[NoChecker], /exit [1-9]/);
  assert.match(Lines[NoChecker], /no visudo/);
  assert.doesNotMatch(
    Lines[Check],
    /-n "\$V"/,
    'the check is not skipped when there is no checker'
  );

  // The move is the last thing done, and the only thing that names the target.
  assert.equal(Lines.at(-1), '');
  assert.equal(Lines.at(-2), Lines[Move]);
  assert.equal(Lines.filter((Line) => Line.includes('showtrak-client-helper-')).length, 1);
});

test('the rule is written beside its target under a name sudo passes over', () => {
  const Script = InstallScript('/home/op/rule', 1000);
  // Moved within one folder, so sudo sees the old rule or the new one, whole.
  assert.match(Script, /^D='\/etc\/sudoers\.d'$/m);
  assert.match(Script, /^T="\$D\/\.[^/"]+"$/m);
  // A machine whose sudo has no such folder is told so, not given one.
  assert.match(Script, /if \[ ! -d "\$D" \]; then .*exit [1-9]/);
  assert.doesNotMatch(Script, /mkdir/);
});

test('the install script quotes the path of the rule, whatever is in it', () => {
  for (const RuleFile of [
    '/home/op/.config/ShowTrakClient/Profile/AdministratorHelper.sudoers',
    '/Users/op/Library/Application Support/ShowTrakClient/Profile/AdministratorHelper.sudoers',
    "/Users/o'brien/Library/Application Support/ShowTrakClient/rule",
    "/Users/op/''/it's/rule'",
    '/Users/op/$HOME/`id`/$(id)/rule',
    '/Users/op/a"b/c\\d/rule',
    '/Users/op/a;b&&c|d>e/*/rule',
    '/Users/op/rule; rm -rf /',
  ]) {
    const Copy = InstallScript(RuleFile, 501)
      .split('\n')
      .find((Line) => Line.startsWith('cp '));
    assert.equal(Copy.endsWith(' "$T"'), true, RuleFile);
    assert.equal(unquote(Copy.slice('cp '.length, -' "$T"'.length)), RuleFile, RuleFile);
  }
});

test("the install script puts the rule in this account's file and no other", () => {
  for (const Uid of [501, 1000]) {
    const Script = InstallScript('/home/op/rule', Uid);
    const Move = Script.split('\n').find((Line) => Line.startsWith('mv '));
    assert.equal(Move.startsWith('mv -f "$T" '), true);
    assert.equal(unquote(Move.slice('mv -f "$T" '.length)), SudoersFileFor(Uid));
    assert.deepEqual(Script.match(/showtrak-client-helper-\d+/g), [
      `showtrak-client-helper-${Uid}`,
    ]);
  }
});

test("removing deletes this account's rule and nothing else", () => {
  assert.deepEqual(RemoveScript(501).split('\n'), [
    'set -e',
    "rm -f '/etc/sudoers.d/showtrak-client-helper-501'",
    '',
  ]);
  const Remove = RemoveScript(1000).split('\n')[1];
  assert.equal(unquote(Remove.slice('rm -f '.length)), SudoersFileFor(1000));
});

test('text for AppleScript is quoted, with its own quotes and backslashes escaped', () => {
  assert.equal(AppleScriptQuote('plain words'), '"plain words"');
  assert.equal(AppleScriptQuote(''), '""');
  assert.equal(AppleScriptQuote('say "hi"'), '"say \\"hi\\""');
  assert.equal(AppleScriptQuote('C:\\x'), '"C:\\\\x"');
  assert.equal(AppleScriptQuote('a\\"b'), '"a\\\\\\"b"');
});

test('quoted for AppleScript, any text reads back as it was', () => {
  // AppleScript escapes a quote and a backslash the way JSON does.
  for (const Text of [
    "/bin/sh '/Users/op/Library/Application Support/ShowTrakClient/install.sh'",
    "/bin/sh '/Users/o'\\''brien/install.sh'",
    'ShowTrak Client wants to install its administrator helper.',
    '" & (do shell script "id") & "',
    '\\',
    '\\"',
    '"\\',
    '\\\\""',
  ]) {
    const Quoted = AppleScriptQuote(Text);
    assert.equal(JSON.parse(Quoted), Text, Text);
    // The only bare quotes are the two around it.
    assert.equal(Quoted.replace(/\\[\\"]/g, '').replace(/[^"]/g, ''), '""', Text);
  }
});

// --- Windows: the scheduled task -----------------------------------------------

test('the task is named for the account, in a folder of its own', () => {
  assert.equal(TaskNameFor('op', NOTE, NOTE), 'ShowTrak\\Client Administrator Helper (op)');
  // Windows does not tell paths apart by capitals.
  assert.equal(
    TaskNameFor('op', NOTE.toUpperCase(), NOTE.toLowerCase()),
    'ShowTrak\\Client Administrator Helper (op)'
  );
  assert.notEqual(TaskNameFor('op', NOTE, NOTE), TaskNameFor('sam', NOTE, NOTE));
});

test('a client keeping its data somewhere else gets a task of its own, the same each time', () => {
  const Test = 'D:\\ShowTrak Test\\Profile\\AdministratorHelper.json';
  const Other = 'D:\\ShowTrak Other\\Profile\\AdministratorHelper.json';
  const Name = TaskNameFor('op', Test, NOTE);
  assert.match(Name, /^ShowTrak\\Client Administrator Helper \(op\) [0-9a-f]{8}$/);
  assert.equal(TaskNameFor('op', Test, NOTE), Name);
  assert.equal(TaskNameFor('op', Test.toUpperCase(), NOTE), Name);
  assert.notEqual(TaskNameFor('op', Other, NOTE), Name);
  assert.notEqual(Name, TaskNameFor('op', NOTE, NOTE));
});

test('what Task Scheduler would not take in a name is replaced', () => {
  assert.equal(
    TaskNameFor('a\\b/c:d*e?f"g<h>i|j', NOTE, NOTE),
    'ShowTrak\\Client Administrator Helper (a_b_c_d_e_f_g_h_i_j)'
  );
  // Ordinary names are left as they are.
  assert.equal(
    TaskNameFor("Jo O'Brien-Smith (2)", NOTE, NOTE),
    "ShowTrak\\Client Administrator Helper (Jo O'Brien-Smith (2))"
  );
  assert.equal(TaskNameFor('', NOTE, NOTE), 'ShowTrak\\Client Administrator Helper (user)');
  const Long = TaskNameFor('x'.repeat(300), NOTE, NOTE);
  assert.equal(Long, `ShowTrak\\Client Administrator Helper (${'x'.repeat(64)})`);
  // One folder deep, whatever the account is called.
  for (const User of ['op', 'CORP\\op', '..\\..\\Microsoft\\Windows\\op', '']) {
    assert.equal(TaskNameFor(User, NOTE, NOTE).split('\\').length, 2, User);
  }
});

test('an argument with nothing special in it is left as it is', () => {
  for (const Argument of [
    FLAG,
    'C:\\src\\ShowTrakClient',
    'C:\\src\\ShowTrakClient\\',
    `--rendezvous=${NOTE}`,
    'a&b|c<d>e^f%g',
  ]) {
    assert.equal(QuoteWindowsArgument(Argument), Argument);
  }
});

test('an argument with a space or a quote in it is quoted the way Windows reads one', () => {
  assert.equal(QuoteWindowsArgument(''), '""');
  assert.equal(QuoteWindowsArgument('a b'), '"a b"');
  assert.equal(QuoteWindowsArgument('a\tb'), '"a\tb"');
  assert.equal(
    QuoteWindowsArgument('--rendezvous=C:\\Users\\Jo Bloggs\\note.json'),
    '"--rendezvous=C:\\Users\\Jo Bloggs\\note.json"'
  );
  // A backslash only matters before a quote, the closing one included.
  assert.equal(QuoteWindowsArgument('C:\\Program Files\\App\\'), '"C:\\Program Files\\App\\\\"');
  assert.equal(QuoteWindowsArgument('say "hi"'), '"say \\"hi\\""');
  assert.equal(QuoteWindowsArgument('a\\"b'), '"a\\\\\\"b"');
});

test('quoted for Windows, a command line reads back as the arguments it was made from', () => {
  const Arguments = [
    FLAG,
    '',
    'C:\\src\\Show Trak Client',
    'C:\\src\\Show Trak Client\\',
    'C:\\src\\ShowTrakClient\\',
    `--rendezvous=C:\\Users\\Jo Bloggs\\AppData\\Roaming\\note.json`,
    'say "hi"',
    '"',
    '\\"',
    '\\\\"',
    'a\\\\\\"b c\\\\',
    'tab\there',
    ' leading and trailing ',
  ];
  assert.deepEqual(windowsArgv(Arguments.map(QuoteWindowsArgument).join(' ')), Arguments);
  for (const Argument of Arguments) {
    assert.deepEqual(windowsArgv(QuoteWindowsArgument(Argument)), [Argument], Argument);
  }
});

test('the task starts on demand only, as the account, with the most rights it has', () => {
  const Xml = TaskXml(SID, { File: SQUIRREL_STUB, Args: [FLAG, `--rendezvous=${NOTE}`] });
  // schtasks is handed this as UTF-16, and the first line has to agree.
  assert.equal(Xml.startsWith('<?xml version="1.0" encoding="UTF-16"?>\r\n<Task '), true);
  assert.equal(Xml.replace(/\r\n/g, '').includes('\n'), false, 'Windows line ends throughout');
  assert.match(Xml, new RegExp(`<UserId>${SID}</UserId>`));
  assert.match(Xml, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(Xml, /<RunLevel>HighestAvailable<\/RunLevel>/);
  // Nothing starts it but being asked to.
  assert.match(Xml, /<Triggers \/>/);
  assert.match(Xml, /<AllowStartOnDemand>true<\/AllowStartOnDemand>/);
  assert.match(Xml, /<Enabled>true<\/Enabled>/);
  // A show runs for as long as it runs, on mains or not, and a second helper
  // may be asked for while the first is still going.
  assert.match(Xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(Xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
  assert.match(Xml, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
  assert.match(Xml, /<MultipleInstancesPolicy>Parallel<\/MultipleInstancesPolicy>/);
  assert.match(Xml, /Delete this task/);
});

test('the task names the program and its arguments apart, quoted for Windows', () => {
  const Command = {
    File: 'C:\\Program Files\\ShowTrak Client\\ShowTrakClient.exe',
    Args: [FLAG, '--rendezvous=C:\\Users\\Jo Bloggs\\note.json'],
  };
  const Xml = TaskXml(SID, Command);
  assert.equal(
    Xml.includes(
      '<Command>C:\\Program Files\\ShowTrak Client\\ShowTrakClient.exe</Command>\r\n' +
        `      <Arguments>${FLAG} &quot;--rendezvous=C:\\Users\\Jo Bloggs\\note.json&quot;</Arguments>`
    ),
    true
  );
});

test('a task registered from here reads back as the same command', () => {
  for (const Command of [
    { File: SQUIRREL_STUB, Args: [FLAG, `--rendezvous=${NOTE}`] },
    { File: SQUIRREL_STUB, Args: [FLAG] },
    { File: SQUIRREL_STUB, Args: [] },
    {
      File: 'C:\\Program Files\\ShowTrak Client\\ShowTrakClient.exe',
      Args: [FLAG, '--rendezvous=C:\\Users\\Jo Bloggs\\AppData\\Roaming\\note.json'],
    },
    {
      File: 'C:\\Users\\R&D <Stage> "Left"\\ShowTrakClient.exe',
      Args: [
        'C:\\src\\Tom & Jo\'s <Show> "Client"\\',
        FLAG,
        '--rendezvous=C:\\Users\\R&D\\a&amp;b\\&lt;note&gt;.json',
      ],
    },
  ]) {
    const Task = ParseTaskXml(TaskXml(SID, Command));
    assert.deepEqual(
      Task,
      {
        Command: Command.File,
        Arguments: Command.Args.map(QuoteWindowsArgument).join(' '),
        RunLevel: 'HighestAvailable',
        Enabled: true,
      },
      JSON.stringify(Command)
    );
    assert.deepEqual(windowsArgv(Task.Arguments), Command.Args, JSON.stringify(Command));
    assert.equal(TaskMatches(Task, Command), true, JSON.stringify(Command));
  }
});

test('a task as Task Scheduler prints it back is read the same', () => {
  // `schtasks /query /xml`: its own layout, its own escapes, more in it.
  const Printed = [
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
    '      <RunLevel>HighestAvailable</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    '  <Triggers />',
    '  <Actions Context="Author">',
    '    <Exec>',
    '      <Command>C:\\Users\\Tom &amp; Jo&apos;s\\ShowTrakClient.exe</Command>',
    `      <Arguments>${FLAG} "--rendezvous=C:\\Users\\Tom &amp; Jo&apos;s\\note.json"</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
  const Command = {
    File: "C:\\Users\\Tom & Jo's\\ShowTrakClient.exe",
    Args: [FLAG, "--rendezvous=C:\\Users\\Tom & Jo's\\note.json"],
  };
  assert.deepEqual(ParseTaskXml(Printed), {
    Command: Command.File,
    Arguments: `${FLAG} "--rendezvous=C:\\Users\\Tom & Jo's\\note.json"`,
    RunLevel: 'HighestAvailable',
    Enabled: true,
  });
  assert.equal(TaskMatches(ParseTaskXml(Printed), Command), true);
});

test('what is not a task at all reads as none', () => {
  for (const Output of [
    undefined,
    null,
    42,
    {},
    '',
    'ERROR: The system cannot find the file specified.',
    '<Tasks><Command>C:\\x.exe</Command></Tasks>',
  ]) {
    assert.equal(ParseTaskXml(Output), null, String(Output));
    assert.equal(TaskMatches(ParseTaskXml(Output), { File: 'C:\\x.exe', Args: [] }), false);
  }
});

test('a task for another program, or with other arguments, is not this one', () => {
  const Command = { File: SQUIRREL_STUB, Args: [FLAG, `--rendezvous=${NOTE}`] };
  const Task = ParseTaskXml(TaskXml(SID, Command));
  assert.equal(TaskMatches(Task, Command), true);
  for (const Other of [
    // Installed for a copy of the app somewhere else.
    { ...Command, File: 'D:\\Old\\ShowTrakClient\\ShowTrakClient.exe' },
    { ...Command, File: SQUIRREL_APP },
    { ...Command, File: `${SQUIRREL_STUB}.bak` },
    // Pointed at another client's note.
    { ...Command, Args: [FLAG, '--rendezvous=D:\\Test\\Profile\\AdministratorHelper.json'] },
    { ...Command, Args: [FLAG] },
    { ...Command, Args: [`--rendezvous=${NOTE}`, FLAG] },
    { ...Command, Args: ['C:\\src\\ShowTrakClient', ...Command.Args] },
    { ...Command, Args: [...Command.Args, '--inspect'] },
    { ...Command, Args: [] },
  ]) {
    assert.equal(TaskMatches(Task, Other), false, JSON.stringify(Other));
  }
});

test('the program is compared as Windows compares paths, the arguments exactly', () => {
  const Command = { File: SQUIRREL_STUB, Args: [FLAG, `--rendezvous=${NOTE}`] };
  const Task = ParseTaskXml(TaskXml(SID, Command));
  assert.equal(TaskMatches(Task, { ...Command, File: SQUIRREL_STUB.toUpperCase() }), true);
  assert.equal(TaskMatches(Task, { ...Command, File: SQUIRREL_STUB.toLowerCase() }), true);
  assert.equal(
    TaskMatches(Task, { ...Command, Args: [FLAG.toUpperCase(), Command.Args[1]] }),
    false
  );
  assert.equal(
    TaskMatches(Task, { ...Command, Args: [FLAG, Command.Args[1].toUpperCase()] }),
    false
  );
});

test('a task that is switched off, or would not run with full rights, does not count', () => {
  const Command = { File: SQUIRREL_STUB, Args: [FLAG, `--rendezvous=${NOTE}`] };
  const Xml = TaskXml(SID, Command);
  assert.equal(TaskMatches(null, Command), false);

  const Disabled = ParseTaskXml(Xml.replace('<Enabled>true</Enabled>', '<Enabled>false</Enabled>'));
  assert.equal(Disabled.Enabled, false);
  assert.equal(TaskMatches(Disabled, Command), false);

  const Limited = ParseTaskXml(Xml.replace('HighestAvailable', 'LeastPrivilege'));
  assert.equal(Limited.RunLevel, 'LeastPrivilege');
  assert.equal(TaskMatches(Limited, Command), false);

  // Task Scheduler leaves out what is at its default: limited rights, enabled.
  const NoRunLevel = ParseTaskXml(Xml.replace(/\s*<RunLevel>[^<]*<\/RunLevel>/, ''));
  assert.equal(NoRunLevel.RunLevel, null);
  assert.equal(TaskMatches(NoRunLevel, Command), false);
  const NoEnabled = ParseTaskXml(Xml.replace(/\s*<Enabled>[^<]*<\/Enabled>/, ''));
  assert.equal(NoEnabled.Enabled, true);
  assert.equal(TaskMatches(NoEnabled, Command), true);
});

test('the account is read from what whoami prints: name, where it is from, and number', () => {
  assert.deepEqual(ParseWhoAmI(`"desktop-7f3k2\\op","${SID}"\r\n`), {
    Name: 'op',
    Domain: 'desktop-7f3k2',
    Sid: SID,
  });
  assert.deepEqual(ParseWhoAmI(`"CORP\\jo.bloggs","${SID}"`), {
    Name: 'jo.bloggs',
    Domain: 'CORP',
    Sid: SID,
  });
  assert.deepEqual(ParseWhoAmI(`"stage pc\\Front Of House" , "${SID}"\n`), {
    Name: 'Front Of House',
    Domain: 'stage pc',
    Sid: SID,
  });
  // No machine or domain in front of it.
  assert.deepEqual(ParseWhoAmI(`"op","${SID}"`), { Name: 'op', Domain: null, Sid: SID });
});

test('a local account goes by its name; one from elsewhere carries where it is from', () => {
  // The machine's own accounts, however the machine's name is cased.
  assert.equal(AccountLabel('op', 'DESKTOP-7F3K2', 'desktop-7f3k2'), 'op');
  assert.equal(AccountLabel('op', null, 'DESKTOP-7F3K2'), 'op');
  // A domain's "sam" and this machine's own "sam" are two accounts: each has a
  // task of its own, and neither registers over the other's.
  assert.equal(AccountLabel('sam', 'CORP', 'STAGE-PC'), 'sam@CORP');
  assert.notEqual(
    TaskNameFor(AccountLabel('sam', 'CORP', 'STAGE-PC'), NOTE, NOTE),
    TaskNameFor(AccountLabel('sam', 'STAGE-PC', 'STAGE-PC'), NOTE, NOTE)
  );
  // Windows not saying what the machine is called: the name still carries it.
  assert.equal(AccountLabel('op', 'STAGE-PC', null), 'op@STAGE-PC');
});

test('anything else whoami might print reads as no account', () => {
  for (const Output of [
    undefined,
    null,
    42,
    {},
    '',
    '\r\n',
    'ERROR: Invalid argument/option',
    'desktop-7f3k2\\op',
    `desktop-7f3k2\\op,${SID}`,
    '"desktop-7f3k2\\op","not a sid"',
    `"","${SID}"`,
  ]) {
    assert.equal(ParseWhoAmI(Output), null, String(Output));
  }
});

test('an account in the Administrators group is an administrator, elevated or not', () => {
  const Elevated =
    '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Mandatory group, Enabled by default, Enabled group, Group owner"';
  const NotElevated = '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"';
  const Others = [
    '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
    '"BUILTIN\\Users","Alias","S-1-5-32-545","Mandatory group, Enabled by default, Enabled group"',
  ];
  assert.equal(ParseIsAdministrator([...Others, Elevated].join('\r\n')), true);
  assert.equal(ParseIsAdministrator([NotElevated, ...Others].join('\r\n')), true);
});

test('an account outside the Administrators group is not an administrator', () => {
  const Standard = [
    '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
    '"BUILTIN\\Users","Alias","S-1-5-32-545","Mandatory group, Enabled by default, Enabled group"',
    '"NT AUTHORITY\\INTERACTIVE","Well-known group","S-1-5-4","Mandatory group, Enabled by default, Enabled group"',
    '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""',
  ].join('\r\n');
  assert.equal(ParseIsAdministrator(Standard), false);
  // Numbers that only start or end the same.
  assert.equal(ParseIsAdministrator('"x","Alias","S-1-5-32-5440",""'), false);
  assert.equal(ParseIsAdministrator('"x","Alias","S-1-5-32-54",""'), false);
  assert.equal(ParseIsAdministrator('"x","Group","S-1-5-21-1-2-3-544",""'), false);
  for (const Output of [undefined, null, 42, {}, '', 'ERROR: Invalid argument/option']) {
    assert.equal(ParseIsAdministrator(Output), false, String(Output));
  }
});

// --- sudo-rs ---------------------------------------------------------------------
// Checked against the real ones: sudo-rs 0.2.13 lists a rule with `\ ` in the
// path and never matches it, and does match `?`; sudo 1.9.17 matches both.

test('sudo-rs is known by the first word of its version', () => {
  for (const Output of ['sudo-rs 0.2.13-0ubuntu1.3\n', 'sudo-rs 0.2.8', '  sudo-rs 1.0\n']) {
    assert.equal(IsSudoRs(Output), true, JSON.stringify(Output));
  }
  for (const Output of [
    'Sudo version 1.9.17p2\nSudoers policy plugin version 1.9.17p2\n',
    'sudo-rsx 1.0',
    'not sudo-rs',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(IsSudoRs(Output), false, JSON.stringify(Output));
  }
});

test('for sudo-rs a space in the path is written as any one character', () => {
  const Command = { File: "/opt/Show Trak/Tom's client", Args: ['--no-sandbox', FLAG] };
  const lineOf = (Rule) => Rule.split('\n').find((Line) => Line.startsWith('#1000 '));
  assert.equal(
    lineOf(SudoersRule(1000, Command, { SpaceAsWildcard: true })),
    "#1000 ALL=(root) NOPASSWD: /opt/Show?Trak/Tom's?client --no-sandbox --administrator-helper"
  );
  for (const Options of [undefined, {}, { SpaceAsWildcard: false }]) {
    assert.equal(
      lineOf(SudoersRule(1000, Command, Options)),
      "#1000 ALL=(root) NOPASSWD: /opt/Show\\ Trak/Tom's\\ client --no-sandbox --administrator-helper",
      JSON.stringify(Options)
    );
  }
  // The only wildcard a rule from here ever has is one written for a space: a
  // path with a ? of its own is not offered a rule at all.
  assert.equal(IsSafeForSudoers({ File: '/opt/what? client', Args: [FLAG] }), false);
});

test('a path with a tab in it is not one a rule can hold', () => {
  for (const File of [
    '/opt/Show\tTrak/client',
    '/opt/Show\vTrak/client',
    '/opt/Show\fTrak/client',
  ]) {
    assert.equal(IsSafeForSudoers({ File, Args: [FLAG] }), false, JSON.stringify(File));
  }
  assert.equal(IsSafeForSudoers({ File: '/opt/Show Trak/client', Args: [FLAG] }), true);
});
