const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Elevation/launcher.ts on macOS and Linux: the sudo rule that
// lets this account start the administrator helper without a password, the
// scripts that install and remove it, quoting for AppleScript, and what changes
// for sudo-rs. Nothing is run.

const {
  AppleScriptQuote,
  InstallScript,
  IsSafeForSudoers,
  IsSudoRs,
  RemoveScript,
  SUDOERS_FOLDER,
  SUDO_CANDIDATES,
  SudoersFileFor,
  SudoersRule,
} = require(path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'launcher.js'));
const { FLAG, LINUX_APP, MAC_APP, command } = require('./helpers/elevation-launcher-fixtures');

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
