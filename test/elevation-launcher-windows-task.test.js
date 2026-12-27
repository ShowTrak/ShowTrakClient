const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Elevation/launcher.ts on Windows: the scheduled task that
// starts the administrator helper with the most rights the account has (its
// name, its XML, reading it back and telling whether it is this one), quoting
// arguments the way Windows reads them, and reading what whoami prints. Nothing
// is run.

const {
  AccountLabel,
  ParseIsAdministrator,
  ParseTaskXml,
  ParseWhoAmI,
  QuoteWindowsArgument,
  TaskMatches,
  TaskNameFor,
  TaskXml,
} = require(path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'launcher.js'));
const {
  FLAG,
  NOTE,
  SQUIRREL_APP,
  SQUIRREL_STUB,
} = require('./helpers/elevation-launcher-fixtures');

const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';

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
    const { Source, ...Task } = ParseTaskXml(TaskXml(SID, Command));
    assert.match(Source, /^ShowTrak Client [0-9a-f]{16}$/);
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
