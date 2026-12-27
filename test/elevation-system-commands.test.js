const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Covers src/Modules/Elevation/system.ts: what removes the administrator helper
// on each system, the helper's command line, the note it reads and the name of
// its Windows task, against the fake machine of
// test/helpers/elevation-system-machine.js. The last two tests touch the real
// machine: `Run` itself (with node as the program) and the file-writing half of
// `RealFacts` (in a temp folder).

const {
  CommandFor,
  DeleteTaskAsAccount,
  ProbeHelper,
  RealFacts,
  RemovalCommand,
  RendezvousFileFor,
  Run,
  TaskNameOf,
} = require(path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'system.js'));
const {
  LINUX,
  MAC,
  NO_SUCH_TASK,
  SCHTASKS,
  WINDOWS,
  WINDOWS_STUB,
  createMachine,
  sudo,
  windows,
} = require('./helpers/elevation-system-machine');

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

test('uninstalling on Windows: the task is looked for, and deleted if this account can', async () => {
  const outcome = async (Answers) => {
    const { Facts, Calls, Written } = createMachine(WINDOWS, windows(Answers));
    const Outcome = await DeleteTaskAsAccount(Facts);
    assert.deepEqual(Written, [], 'an uninstall writes nothing');
    const Tasks = Calls.filter((Call) => Call.File === SCHTASKS).map((Call) => Call.Args);
    return { Outcome, Tasks, Facts };
  };

  // No helper installed: nothing is deleted, or started to delete it.
  const None = await outcome({ Tasks: { '/query': NO_SUCH_TASK } });
  assert.equal(None.Outcome, 'none');
  assert.deepEqual(
    None.Tasks.map((Args) => Args[0]),
    ['/query']
  );

  // The usual: it takes administrator rights.
  const Refused = await outcome({ Tasks: { '/query': { Code: 0 }, '/delete': { Code: 1 } } });
  assert.equal(Refused.Outcome, 'refused');
  // The same task the helper would be asked to delete.
  assert.deepEqual(Refused.Tasks.at(-1), (await RemovalCommand(Refused.Facts)).Args);

  // The uninstaller itself runs as administrator.
  const Deleted = await outcome({ Tasks: { '/query': { Code: 0 }, '/delete': { Code: 0 } } });
  assert.equal(Deleted.Outcome, 'deleted');

  assert.equal((await outcome({ Who: '' })).Outcome, 'none');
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
