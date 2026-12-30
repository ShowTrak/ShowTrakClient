const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// src/Modules/Files: the files of this machine for the Files tab of ShowTrak Server. The
// program that does the work is a stand-in here that says what each test has it say; the
// last tests use the real one (native/remote-desktop), where there is one for this system.

const { createFilePreference, createSilentLogger } = require('./test-helpers');

const DIST = path.join(__dirname, '..', 'dist', 'Modules');
const file = (...Parts) => path.join(DIST, ...Parts);
const FILES = ['index', 'agent', 'reach', 'requests', 'jobs', 'carry'].map((Name) =>
  file('Files', `${Name}.js`)
);
// From `npm run build:native`. Not there where nobody has built it.
const PROGRAM = path.join(
  __dirname,
  '../native/remote-desktop/prebuilt',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'showtrak-desktop.exe' : 'showtrak-desktop'
);
const HERE = path.resolve('/show');
const at = (...Parts) => path.join(HERE, ...Parts);
const turn = () => new Promise((Done) => setImmediate(Done));

async function until(What, Is) {
  for (let Tries = 0; Tries < 500; Tries++) {
    const Found = Is();
    if (Found) return Found;
    await new Promise((Done) => setTimeout(Done, 10));
  }
  throw new Error(`Never came: ${What}`);
}

/** As on another system. */
function on(t, platform) {
  const Real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...Real, value: platform });
  t.after(() => Object.defineProperty(process, 'platform', Real));
}

/** Put these in the place of modules, and load the ones to test anew. */
function load(t, StandIns) {
  const Before = new Map();
  for (const File of [...FILES, ...Object.keys(StandIns)]) {
    Before.set(File, require.cache[File]);
    delete require.cache[File];
  }
  for (const [File, exports] of Object.entries(StandIns)) {
    require.cache[File] = { id: File, filename: File, loaded: true, exports };
  }
  t.after(() => {
    for (const [File, Module] of Before) {
      if (Module) require.cache[File] = Module;
      else delete require.cache[File];
    }
  });
  const [{ Manager }, , Reach, , , Carry] = FILES.map((File) => require(File));
  return { Manager, Reach, Carry };
}

/** A program that answers with what `Answer` makes of each question. */
function program(Asked, Answer) {
  const Process = new EventEmitter();
  Process.stdout = new EventEmitter();
  Process.tell = (Message) =>
    Process.stdout.emit('data', Buffer.from(`${JSON.stringify(Message)}\n`));
  Process.ended = false;
  Process.EndInput = () => {
    Process.ended = true;
    setImmediate(() => Process.emit('close', 0, null));
  };
  Process.Say = (Text) => {
    for (const Line of Text.trim().split('\n')) {
      const { id, op, ...Fields } = JSON.parse(Line);
      Asked.push([op, Fields, id]);
      if (op === 'cancel') {
        Process.tell({ id, error: { code: 'cancelled', message: 'It was cancelled' } });
        continue;
      }
      const Said = Answer(op, Fields, (progress) => Process.tell({ id, progress }));
      if (Said === undefined) continue;
      setImmediate(() => Process.tell(Said.code ? { id, error: Said } : { id, ok: Said }));
    }
  };
  return Process;
}

function rig(t, { helper = false } = {}) {
  const state = {
    helper,
    allowed: true,
    own: [],
    elevated: [],
    started: [],
    shown: [],
    trashed: [],
    cannotOpen: '',
    answer: () => ({}),
    elevatedAnswer: () => ({}),
  };
  const Loaded = load(t, {
    [require.resolve('electron')]: {
      app: {
        getPath: (Name) => {
          if (Name === 'music') throw new Error('No such folder');
          return Name === 'home' ? os.homedir() : at('not there', Name);
        },
      },
      shell: {
        showItemInFolder: (File) => state.shown.push(['show', File]),
        openPath: async (File) => (state.shown.push(['open', File]), state.cannotOpen),
        trashItem: async (File) => {
          if (File.includes('stuck')) throw new Error('No bin there');
          state.trashed.push(File);
        },
      },
    },
    [file('Logger', 'index.js')]: { CreateLogger: () => createSilentLogger() },
    [file('RemoteDesktop', 'program.js')]: { FindProgram: () => '/opt/showtrak-desktop' },
    [file('FileTransfer', 'preference.js')]: createFilePreference({
      IsAllowed: () => state.allowed,
    }),
    [file('Elevation', 'index.js')]: {
      Manager: {
        Mode: () => (state.helper ? 'helper' : 'none'),
        StartFailing: () => false,
      },
    },
  });
  const start = (Name, Asked, Answer) => () => {
    const Process = program(Asked, (...Args) => state[Answer](...Args));
    state.started.push([Name, Process]);
    return Process;
  };
  Loaded.Reach.UseAgents(
    start('own', state.own, 'answer'),
    start('administrator', state.elevated, 'elevatedAnswer')
  );
  t.after(() => Loaded.Manager.Close());
  const ask = (Request) => Loaded.Manager.Request(Request, true);
  return { ...Loaded, state, ask };
}

test('nothing is said of the files unless that is allowed, and encrypted', async (t) => {
  const { Manager, state } = rig(t);
  assert.equal(Manager.IsAvailable(true), true);
  const Denied = { Ok: false, Code: 'denied', Error: 'This client does not allow it' };
  assert.deepEqual(await Manager.Request({ Op: 'places' }, false), Denied);
  assert.deepEqual(Manager.StartJob({ JobID: 'j1' }, false), Denied);
  state.allowed = false;
  assert.deepEqual(await Manager.Request({ Op: 'places' }, true), Denied);
  assert.deepEqual(state.started, []);
});

test('places are the folders there are, and the drives', async (t) => {
  const { ask, state } = rig(t);
  const Drives = [{ Kind: 'fixed', Name: '/', Path: '/', Total: 2, Free: 1 }];
  state.answer = () => ({ drives: Drives });
  const Reply = await ask({ Op: 'places' });
  assert.deepEqual(Reply.Folders, [{ Kind: 'home', Name: 'Home', Path: os.homedir() }]);
  assert.deepEqual(Reply.Drives, Drives);
  assert.ok(['windows', 'macos', 'linux'].includes(Reply.Platform));
  await ask({ Op: 'places' });
  assert.equal(state.started.length, 1, 'the same program answers again');
});

test('a long folder goes in pieces, all of the same moment', async (t) => {
  const { ask, state } = rig(t);
  const Entries = Array.from({ length: 9000 }, (_, Index) => [`file ${Index}`, 'f', 1, 1, '']);
  state.answer = (_Op, { unless }) =>
    unless === 's1'
      ? { stamp: 's1', same: true, entries: [] }
      : { stamp: 's1', entries: Entries, writable: true, free: 5 };
  const First = await ask({ Op: 'list', Path: HERE });
  assert.ok(First.Next > 0 && First.Next < 9000);
  assert.deepEqual([First.Path, First.Separator, First.Free], [HERE, path.sep, 5]);
  const Got = [...First.Entries];
  for (let From = First.Next; From;) {
    const More = await ask({ Op: 'list', Path: HERE, Unless: 's1', From });
    Got.push(...More.Entries);
    From = More.Next;
  }
  assert.deepEqual(Got, Entries);
  assert.equal(state.own.length, 1, 'read once');
  const Same = await ask({ Op: 'list', Path: HERE, Unless: 's1' });
  assert.deepEqual([Same.Same, Same.Entries.length], [true, 0]);
  const Gone = await ask({ Op: 'list', Path: HERE, Unless: 's0', From: 5 });
  assert.match(Gone.Error, /changed meanwhile/);
});

test('only a whole path is looked at', async (t) => {
  const { ask, state } = rig(t);
  for (const Path of ['show', '../x', '', 7, `${HERE}\0`]) {
    assert.match((await ask({ Op: 'list', Path })).Error, /not a whole path/);
  }
  assert.match((await ask({ Op: 'burn' })).Error, /Update ShowTrak Client/);
  assert.deepEqual(state.own, []);
});

test('what this user may not do is asked of the administrator helper, when there is one', async (t) => {
  const { ask, state } = rig(t);
  const denied = () => ({ code: 'denied', message: 'No permission' });
  state.answer = denied;
  state.elevatedAnswer = () => ({ path: at('New') });
  const Make = { Op: 'make', Folder: HERE, Name: 'New' };
  assert.deepEqual(await ask(Make), { Ok: false, Code: 'denied', Error: 'No permission' });
  assert.deepEqual(state.elevated, []);
  state.helper = true;
  assert.deepEqual(await ask(Make), { Ok: true, Path: at('New') });
  assert.deepEqual(state.elevated[0].slice(0, 2), ['make', { folder: HERE, name: 'New' }]);
  // One that cannot be reached changes nothing about the answer there was.
  state.elevatedAnswer = () => ({ code: 'failed', message: 'It did not start' });
  assert.equal((await ask(Make)).Error, 'No permission');
  state.elevatedAnswer = () => ({ code: 'exists', message: 'It is there already' });
  assert.equal((await ask(Make)).Code, 'exists');
  // Anything else than "no permission" is not a matter for an administrator.
  const Asked = state.elevated.length;
  state.answer = () => ({ code: 'missing', message: 'It is not there' });
  assert.equal((await ask(Make)).Code, 'missing');
  assert.equal(state.elevated.length, Asked);
});

test('a folder that only the helper can open says so, and is grey without one', async (t) => {
  const { ask, state } = rig(t);
  state.answer = () => ({
    stamp: 's1',
    entries: [
      ['root', 'd', 0, 0, 'xh'],
      ['a', 'f', 0, 0, ''],
    ],
    writable: false,
    free: 1,
  });
  const Alone = await ask({ Op: 'list', Path: HERE });
  assert.deepEqual([Alone.Entries[0][4], Alone.Writable], ['xh', false]);
  state.helper = true;
  const Helped = await ask({ Op: 'list', Path: HERE });
  assert.deepEqual([Helped.Entries[0][4], Helped.Writable], ['ah', true]);
});

test('opening and showing are done by whoever is signed in', async (t) => {
  const { ask, state } = rig(t);
  state.answer = () => ({ names: [] });
  const There = __filename;
  assert.equal((await ask({ Op: 'open', Path: There })).Ok, true);
  assert.equal((await ask({ Op: 'show', Path: There })).Ok, true);
  assert.deepEqual(state.shown[0], ['open', There]);
  assert.equal(state.shown.length, 2);
  state.cannotOpen = 'no program';
  assert.match((await ask({ Op: 'open', Path: There })).Error, /no program that opens it/);
  assert.equal((await ask({ Op: 'open', Path: at('gone') })).Code, 'missing');
  state.answer = () => ({ names: ['gone'] });
  assert.equal((await ask({ Op: 'open', Path: at('gone') })).Code, 'denied');
});

test('the program ends when nobody asks anything, and is started again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ask, state } = rig(t);
  state.answer = () => ({ names: [] });
  const Ask = () => ask({ Op: 'exists', Folder: HERE, Names: ['a'] });
  await Ask();
  t.mock.timers.tick(50_000);
  await Ask();
  t.mock.timers.tick(50_000);
  assert.equal(state.started[0][1].ended, false);
  t.mock.timers.tick(10_000);
  assert.equal(state.started[0][1].ended, true);
  assert.equal((await Ask()).Ok, true);
  assert.equal(state.started.length, 2);
  // One that dies says so to whoever waits, and the next question starts another.
  state.answer = () => undefined;
  const Waiting = Ask();
  await Promise.resolve();
  state.started[1][1].emit('close', 1, null);
  assert.match((await Waiting).Error, /cannot be reached/);
  state.answer = () => ({ names: [] });
  assert.equal((await Ask()).Ok, true);
});

const JOB = {
  JobID: 'j1',
  Action: 'copy',
  Paths: [at('a')],
  Folder: at('b'),
  Conflicts: 'replace',
};

function jobs(t, options) {
  const Rig = rig(t, options);
  const Said = [];
  Rig.Manager.ReportJobsTo((Progress) => Said.push(structuredClone(Progress)));
  const run = (More = {}) => Rig.Manager.StartJob({ ...JOB, ...More }, true);
  const over = (JobID = 'j1') =>
    until('the end of the job', () =>
      Said.find((Progress) => Progress.JobID === JobID && Progress.State !== 'running')
    );
  return { ...Rig, Said, run, over };
}

test('a job says how far it is, also to a server that comes back', async (t) => {
  const { Manager, state, Said, run, over } = jobs(t);
  let Go;
  state.answer = (Op, _Fields, Progress) => {
    assert.equal(Op, 'copy');
    Progress({ Total: { Files: 2, Folders: 0, Bytes: 10 }, DoneBytes: 4, DoneFiles: 1 });
    Go = () => state.started[0][1].tell({ id: 1, ok: { DoneBytes: 10, DoneFiles: 2 } });
  };
  assert.deepEqual(run(), { Ok: true });
  assert.equal(Said.length, 0, 'not before the server heard that it started');
  await until('some progress', () => Said.length);
  assert.deepEqual([Said[0].State, Said[0].DoneBytes], ['running', 4]);
  assert.deepEqual(run(), { Ok: true }, 'asked twice, it is done once');
  Manager.ReportJobsTo(null);
  const Again = [];
  Manager.ReportJobsTo((Progress) => Again.push(structuredClone(Progress)));
  assert.equal(Again[0].DoneBytes, 4);
  Go();
  await until('the end', () => Again.at(-1).State === 'done');
  assert.deepEqual(state.own[0][1], { paths: JOB.Paths, folder: JOB.Folder, conflicts: 'replace' });
  assert.equal(await Promise.race([over(), turn()]), undefined);
});

test('a job is given to whoever can do all of it', async (t) => {
  const { state, run, over } = jobs(t, { helper: true });
  state.answer = (Op) => (Op === 'reach' ? { reaches: state.reaches } : { DoneFiles: 1 });
  state.elevatedAnswer = () => ({ DoneFiles: 2 });
  state.reaches = true;
  run();
  assert.equal((await over()).DoneFiles, 1);
  assert.deepEqual(state.own[0][1], { paths: JOB.Paths, folder: JOB.Folder, for: 'read' });
  state.reaches = false;
  run({ JobID: 'j2', Action: 'delete', Forever: true });
  assert.equal((await over('j2')).DoneFiles, 2);
  assert.deepEqual(state.elevated[0].slice(0, 2), ['delete', { paths: JOB.Paths }]);
});

test('a job that is cancelled says so, and one that fails says why', async (t) => {
  const { Manager, state, run, over } = jobs(t);
  state.answer = () => undefined;
  run();
  await until('the question', () => state.own.length);
  Manager.CancelJob('j1');
  Manager.CancelJob('unknown');
  assert.deepEqual([(await over()).State, (await over()).Cancelled], ['failed', true]);
  // Before it even began.
  run({ JobID: 'j2' });
  Manager.CancelJob('j2');
  assert.equal((await over('j2')).Cancelled, true);
  assert.equal(state.own.filter(([Op]) => Op === 'copy').length, 1);
  state.answer = () => ({ code: 'failed', message: 'The disk is full' });
  run({ JobID: 'j3' });
  const Failed = await over('j3');
  assert.deepEqual([Failed.Error, Failed.Cancelled], ['The disk is full', undefined]);
  for (const Wrong of [{ Action: 'burn' }, { Paths: [] }, { Paths: ['a'] }, { Folder: 'b' }]) {
    assert.equal(run({ JobID: 'j4', ...Wrong }).Ok, false);
  }
});

test('what is deleted goes to the bin, and what cannot is said and left alone', async (t) => {
  on(t, 'linux');
  const { state, run, over } = jobs(t);
  state.answer = (Op, { paths }) => {
    assert.equal(Op, 'reach');
    return { reaches: !paths[0].includes('locked') };
  };
  const Paths = [at('a'), at('stuck'), at('stuck locked'), at('c')];
  run({ Action: 'delete', Paths });
  const Done = await over();
  assert.deepEqual(state.trashed, [at('a'), at('c')]);
  assert.deepEqual([Done.State, Done.DoneFiles, Done.NotBinned], ['done', 2, [at('stuck')]]);
  // Nobody here may: asking whether to delete it for good would lead nowhere.
  assert.deepEqual(Done.Problems, [{ Path: 'stuck locked', Error: 'Permission denied' }]);
  assert.equal(Done.Failed, 1);
  state.helper = true;
  run({ JobID: 'j2', Action: 'delete', Paths });
  assert.deepEqual((await over('j2')).NotBinned, [at('stuck'), at('stuck locked')]);
});

test('on Windows the program does it, for Electron would ask on the screen', async (t) => {
  on(t, 'win32');
  const { state, run, over } = jobs(t);
  state.answer = (Op, { paths }) => {
    assert.equal(Op, 'bin');
    const Problems = [{ Path: 'open.txt', Error: 'Another program is using it' }];
    return { DoneFiles: 1, Failed: 1, Problems, never: [paths[1]], denied: [paths[2]] };
  };
  const Paths = [at('a'), at('stuck'), at('locked')];
  run({ Action: 'delete', Paths });
  const Done = await over();
  assert.deepEqual(state.trashed, []);
  assert.deepEqual([Done.DoneFiles, Done.Failed, Done.NotBinned], [1, 2, [Paths[1]]]);
  assert.deepEqual(Done.Problems[1], { Path: 'locked', Error: 'Permission denied' });
  assert.equal('never' in Done, false);
  state.helper = true;
  run({ JobID: 'j2', Action: 'delete', Paths });
  assert.deepEqual((await over('j2')).NotBinned, Paths.slice(1));
});

test('File Management switched off ends all of it', async (t) => {
  const { Manager, state, run, over } = jobs(t);
  state.answer = () => undefined;
  run();
  await until('the question', () => state.own.length);
  Manager.Recheck();
  assert.equal(state.started[0][1].ended, false);
  state.allowed = false;
  Manager.Recheck();
  assert.equal(state.started[0][1].ended, true);
  assert.equal((await over()).State, 'failed');
});

test('what arrives where only the helper may write takes a way round', async (t) => {
  const { Carry, state } = rig(t, { helper: true });
  const Folder = at('locked');
  state.answer = () => ({ writable: false });
  state.elevatedAnswer = () => ({ Failed: 0, Problems: [{ Path: 'b', Error: 'No' }] });
  const Place = Carry.PlaceIn(Folder, 'keep-both');
  const Between = await Place.Open();
  t.after(() => fs.rmSync(Between, { recursive: true, force: true }));
  assert.notEqual(Between, Folder);
  fs.writeFileSync(path.join(Between, 'a.wav'), 'a');
  assert.deepEqual(await Place.Keep(), [{ Path: 'b', Error: 'No' }]);
  assert.deepEqual(state.elevated[0].slice(0, 2), [
    'move',
    { paths: [path.join(Between, 'a.wav')], folder: Folder, conflicts: 'keep-both', fresh: true },
  ]);
  assert.equal(fs.existsSync(Between), false);
});

// --- The real program ---------------------------------------------------------------------

test('the real program lists, copies and deletes', { skip: !fs.existsSync(PROGRAM) }, async (t) => {
  const Work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'files-')));
  t.after(() => fs.rmSync(Work, { recursive: true, force: true }));
  const { Manager, Reach, Said, run, over, ask } = jobs(t);
  Reach.UseAgents(
    () => {
      const Child = spawn(PROGRAM, ['files'], { stdio: ['pipe', 'pipe', 'ignore'] });
      return Object.assign(Child, {
        Say: (Text) => void Child.stdin.write(Text),
        EndInput: () => void Child.stdin.end(),
      });
    },
    () => assert.fail('There is no helper')
  );
  fs.mkdirSync(path.join(Work, 'Cues', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(Work, 'Cues', 'deep', 'é 🎵.wav'), Buffer.alloc(300_000, 7));
  const list = async (...Parts) => {
    const Reply = await ask({ Op: 'list', Path: path.join(Work, ...Parts) });
    return Reply.Entries.map(([Name]) => Name).sort();
  };
  assert.deepEqual(await list(), ['Cues']);
  assert.ok((await ask({ Op: 'places' })).Drives.length > 0);
  assert.equal((await ask({ Op: 'make', Folder: Work, Name: 'New' })).Path, path.join(Work, 'New'));
  const Second = await ask({ Op: 'make', Folder: Work, Name: 'New' });
  assert.equal(Second.Path, path.join(Work, 'New (2)'));
  const Taken = await ask({ Op: 'rename', Path: Second.Path, Name: 'New' });
  assert.equal(Taken.Code, 'exists');
  const Copy = { Paths: [path.join(Work, 'Cues')], Folder: path.join(Work, 'New') };
  run(Copy);
  assert.deepEqual([(await over()).State, (await over()).DoneBytes], ['done', 300_000]);
  assert.deepEqual(await list('New', 'Cues', 'deep'), ['é 🎵.wav']);
  run({ JobID: 'j2', Action: 'delete', Paths: Copy.Paths, Forever: true });
  assert.equal((await over('j2')).State, 'done');
  assert.deepEqual(await list(), ['New', 'New (2)']);
  assert.equal((await ask({ Op: 'list', Path: Copy.Paths[0] })).Code, 'missing');
  assert.ok(Said.length >= 2);
  Manager.Close();
});
