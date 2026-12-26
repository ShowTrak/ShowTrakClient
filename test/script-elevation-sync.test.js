// Running a script as administrator (Client 3.32.0+): files on disk that are not
// the ones the pinned server has are put right by syncing again, and judged
// afresh; deploying one leaves only the server's files (a script that does not
// run as administrator keeps its own: script-own-files.test.js), and takes away
// the folders of scripts the server no longer has. The rules for whether a run gets
// administrator rights are set out in script-elevation.test.js; the
// ScriptManager and the stand-in helper are set up by
// test/helpers/script-elevation-harness.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const Runtime = require('@showtrak/protocol/runtime');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const {
  BODY,
  FILE,
  PINNED,
  SERVER_ELEVATED,
  refused,
  setup,
} = require('./helpers/script-elevation-harness');

// Why the two tests about names in another case are skipped on Linux.
const CASE_MATTERS =
  process.platform === 'linux' && 'on Linux a name in another case is another file';

// --- Put right by syncing again ---------------------------------------------------

// What Deploy Scripts does, with nothing to fetch: every listed file is here.
const deployAgain = ({ mod, entry }) =>
  mod.Manager.DownloadScripts('127.0.0.1', 1, [entry], { Trust: PINNED });

test('files that are not the ones the server has are synced again, and then it runs', async () => {
  // The sync puts the server's file back, as a deploy would.
  const H = await setup({
    resync: async ({ scriptFile }) => fs.writeFileSync(scriptFile, BODY, 'utf8'),
  });
  fs.writeFileSync(H.scriptFile, `${BODY}echo something-else\n`, 'utf8');
  const { result } = await H.run(SERVER_ELEVATED);
  assert.deepEqual(result, [null, true]);
  assert.equal(H.state.resyncs, 1);
  assert.equal(H.state.spawned.length, 1, 'run as administrator after all');

  // Nothing wrong the next time: nothing synced.
  assert.deepEqual((await H.run(SERVER_ELEVATED)).result, [null, true]);
  assert.equal(H.state.resyncs, 1);
});

test('a file the server does not list is taken away by the sync, and then it runs', async () => {
  const H = await setup({ resync: deployAgain, script: { Elevated: true } });
  const Planted = path.join(H.scriptFolder, 'local-overrides.sh');
  fs.writeFileSync(Planted, 'echo not-from-the-server\n', 'utf8');
  fs.mkdirSync(path.join(H.scriptFolder, 'old', 'deeper'), { recursive: true });
  fs.writeFileSync(path.join(H.scriptFolder, 'old', 'deeper', 'left.sh'), 'echo old\n', 'utf8');

  const { result } = await H.run(SERVER_ELEVATED);
  assert.deepEqual(result, [null, true]);
  assert.equal(H.state.resyncs, 1);
  assert.deepEqual(fs.readdirSync(H.scriptFolder), [FILE]);
});

test('without a way to sync, a file the server does not list still stops the run', async () => {
  const H = await setup();
  fs.writeFileSync(path.join(H.scriptFolder, 'local-overrides.sh'), 'echo x\n', 'utf8');
  assert.match(await refused(H, SERVER_ELEVATED), /not the ones the server has/);
});

test('a sync that fails, or does not put it right, leaves the run refused', async () => {
  const Failing = await setup({
    resync: async () => {
      throw new Error('not connected to the server');
    },
  });
  fs.writeFileSync(Failing.scriptFile, 'echo tampered\n', 'utf8');
  assert.match(
    await refused(Failing, SERVER_ELEVATED),
    /Syncing them again did not put that right/
  );
  assert.equal(Failing.state.resyncs, 1);

  const Useless = await setup({ resync: async () => {} });
  fs.writeFileSync(Useless.scriptFile, 'echo tampered\n', 'utf8');
  assert.match(await refused(Useless, SERVER_ELEVATED), /not the ones the server has/);
  // Once: it is not tried over and over.
  assert.equal(Useless.state.resyncs, 1);
});

test('what the sync brings is judged afresh: a script no longer set to run as administrator just runs', async () => {
  // The server changed the script since: the sync brings the catalog as it is
  // now, and the run goes by that.
  const H = await setup({
    script: { Elevated: true },
    resync: async ({ mod, entry }) => {
      await mod.Manager.SetScripts([{ ...entry, Elevated: false }], { Trusted: true });
    },
  });
  fs.writeFileSync(path.join(H.scriptFolder, 'extra.txt'), 'x', 'utf8');
  const { result, output } = await H.run({ Encrypted: true });
  assert.deepEqual(result, [null, true]);
  assert.equal(H.state.spawned.length, 0, 'not through the helper');
  assert.match(output.map((Entry) => Entry[1]).join(''), /ran-directly/);
});

test('a script the sync no longer brings is not run at all', async () => {
  const H = await setup({
    resync: async ({ mod }) => mod.Manager.SetScripts([], { Trusted: true }),
  });
  fs.writeFileSync(H.scriptFile, 'echo tampered\n', 'utf8');
  assert.equal(await refused(H, SERVER_ELEVATED), 'Script not found.');
});

test('an ordinary run syncs nothing, whatever is in the folder', async () => {
  const H = await setup({ resync: deployAgain });
  fs.writeFileSync(path.join(H.scriptFolder, 'extra.txt'), 'x', 'utf8');
  assert.deepEqual((await H.run({ Elevated: false, Encrypted: true })).result, [null, true]);
  assert.equal(H.state.resyncs, 0);
  assert.ok(fs.existsSync(path.join(H.scriptFolder, 'extra.txt')));
});

// --- Deploying leaves only the server's files ---------------------------------------

test('deploying a script that runs as administrator takes away what the server does not list, and nothing it does', async () => {
  const Lib = 'echo helper-library\n';
  const H = await setup({
    script: {
      Elevated: true,
      Files: [
        { Path: FILE, Type: 'file', Checksum: Runtime.ChecksumBuffer(Buffer.from(BODY)) },
        { Path: 'lib', Type: 'directory' },
        {
          Path: 'lib\\common.sh',
          Type: 'file',
          Checksum: Runtime.ChecksumBuffer(Buffer.from(Lib)),
        },
        { Path: 'empty', Type: 'directory' },
      ],
    },
  });
  const In = (...Parts) => path.join(H.scriptFolder, ...Parts);
  fs.mkdirSync(In('lib'));
  fs.writeFileSync(In('lib', 'common.sh'), Lib, 'utf8');
  // Left from an older version, written by the script, or put there.
  fs.writeFileSync(In('removed-last-week.sh'), 'echo old\n', 'utf8');
  fs.writeFileSync(In('lib', 'stale.sh'), 'echo old\n', 'utf8');
  fs.mkdirSync(In('cache', 'deep'), { recursive: true });
  fs.writeFileSync(In('cache', 'deep', 'blob'), 'x', 'utf8');
  // Another script's folder is none of this one's business.
  const Neighbour = path.join(path.dirname(H.scriptFolder), 'script-2');
  fs.mkdirSync(Neighbour);
  fs.writeFileSync(path.join(Neighbour, 'run.sh'), 'echo other\n', 'utf8');

  await H.Manager.DownloadScripts(
    '127.0.0.1',
    1,
    [H.entry, { ID: 'script-2', Name: 'Other', Files: [] }],
    { Trust: PINNED }
  );

  assert.deepEqual(fs.readdirSync(H.scriptFolder).sort(), ['empty', 'lib', FILE].sort());
  assert.deepEqual(fs.readdirSync(In('lib')), ['common.sh']);
  assert.equal(fs.readFileSync(H.scriptFile, 'utf8'), BODY);
  assert.ok(fs.existsSync(path.join(Neighbour, 'run.sh')));
});

test('a link in the folder is removed as the link it is, never followed', async () => {
  const H = await setup({ script: { Elevated: true } });
  const Outside = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-elevated-outside-'));
  fs.writeFileSync(path.join(Outside, 'keep.txt'), 'mine', 'utf8');
  // A junction on Windows: the link to a folder any account may make there.
  fs.symlinkSync(Outside, path.join(H.scriptFolder, 'link'), 'junction');
  await H.Manager.DownloadScripts('127.0.0.1', 1, [H.entry], { Trust: PINNED });
  assert.deepEqual(fs.readdirSync(H.scriptFolder), [FILE]);
  assert.equal(fs.readFileSync(path.join(Outside, 'keep.txt'), 'utf8'), 'mine');
});

test('a catalog that lists no files for a script takes nothing away', async () => {
  const H = await setup({ script: { Elevated: true, Files: [] } });
  fs.writeFileSync(path.join(H.scriptFolder, 'extra.txt'), 'x', 'utf8');
  await H.Manager.DownloadScripts('127.0.0.1', 1, [H.entry], { Trust: PINNED });
  assert.deepEqual(fs.readdirSync(H.scriptFolder).sort(), ['extra.txt', FILE].sort());
});

test(
  'a name the file system takes for a listed one is that file',
  { skip: CASE_MATTERS },
  async () => {
    const H = await setup();
    const Listed = [{ ...H.entry.Files[0], Path: FILE.toUpperCase() }];
    assert.deepEqual(H._internal.FindUnlistedFiles(H.scriptFolder, Listed), []);
  }
);

// --- Scripts the server no longer has ------------------------------------------------

test('deploying takes away the folders of scripts the server no longer has', async () => {
  const H = await setup();
  const Root = path.dirname(H.scriptFolder);
  fs.mkdirSync(path.join(Root, 'deleted-script', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(Root, 'deleted-script', 'lib', 'run.sh'), 'echo gone\n', 'utf8');
  fs.writeFileSync(path.join(Root, 'stray.txt'), 'x', 'utf8');
  await H.Manager.DownloadScripts('127.0.0.1', 1, [H.entry], { Trust: PINNED });
  assert.deepEqual(fs.readdirSync(Root), ['script-1']);
  assert.equal(fs.readFileSync(H.scriptFile, 'utf8'), BODY);
});

test('a server with no scripts left leaves none here', async () => {
  const H = await setup();
  await H.Manager.DownloadScripts('127.0.0.1', 1, [], { Trust: PINNED });
  assert.deepEqual(fs.readdirSync(path.dirname(H.scriptFolder)), []);
});

test('an answer that is not a catalog takes no script away', async () => {
  const H = await setup();
  const Root = path.dirname(H.scriptFolder);
  fs.mkdirSync(path.join(Root, 'other'));
  await H.Manager.DownloadScripts('127.0.0.1', 1, null, { Trust: PINNED });
  await H.Manager.DownloadScripts('127.0.0.1', 1, undefined, { Trust: PINNED });
  assert.deepEqual(fs.readdirSync(Root).sort(), ['other', 'script-1']);
});

test('a script with something wrong with it does not keep another from being put right', async () => {
  // The log an administrator script wrote beside itself stops its next run until
  // a sync has taken it away. A broken script earlier in the list must not
  // stop that for every script after it.
  const Broken = { ID: 'broken', isValid: false, Files: [] };
  const H = await setup({
    script: { Elevated: true },
    resync: ({ mod, entry }) =>
      mod.Manager.DownloadScripts('127.0.0.1', 1, [Broken, entry], { Trust: PINNED }),
  });
  fs.writeFileSync(path.join(H.scriptFolder, 'run.log'), 'ran\n', 'utf8');
  const { result } = await H.run(SERVER_ELEVATED);
  assert.deepEqual(result, [null, true]);
  assert.deepEqual(fs.readdirSync(H.scriptFolder), [FILE]);
});

test('nothing is taken away by a deploy in which a file failed', async () => {
  const H = await setup();
  const Root = path.dirname(H.scriptFolder);
  fs.mkdirSync(path.join(Root, 'other'));
  await assert.rejects(
    H.Manager.DownloadScripts('127.0.0.1', 1, [H.entry, { Name: 'no id' }], { Trust: PINNED })
  );
  assert.deepEqual(fs.readdirSync(Root).sort(), ['other', 'script-1']);
});

test(
  'a script folder spelt in another case is still that script',
  { skip: CASE_MATTERS },
  async () => {
    const H = await setup();
    const Left = await H._internal.RemoveUnlistedScripts(path.dirname(H.scriptFolder), [
      { ...H.entry, ID: 'SCRIPT-1' },
    ]);
    assert.deepEqual(Left, []);
    assert.ok(fs.existsSync(H.scriptFile));
  }
);
