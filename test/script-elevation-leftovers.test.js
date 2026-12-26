// Running a script as administrator (Client 3.32.0+): what a run as
// administrator left behind (folders this account cannot empty, removed by the
// helper, and only inside the scripts folder), and that the files a run as
// administrator starts are ones the catalog vouches for. The rules for whether
// a run gets administrator rights are set out in script-elevation.test.js; the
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
  POSIX,
  SERVER_ELEVATED,
  printed,
  refused,
  scriptPrinting,
  setup,
} = require('./helpers/script-elevation-harness');

// Why the tests in which the helper removes something are skipped on Windows.
const HELPER_REMOVES = POSIX
  ? false
  : "the helper is only asked to remove things on macOS and Linux: on Windows what a script run as administrator leaves stays this account's to delete";

// --- What a run as administrator left behind -----------------------------------------

// A folder this account cannot empty, without being root to make one: removing
// `Denied` fails the way it does for a folder that is root's.
function denyRemoval(t, Denied) {
  const Real = fs.rmSync;
  t.mock.method(fs, 'rmSync', (Target, Options) => {
    if (path.resolve(String(Target)) === path.resolve(Denied)) {
      throw Object.assign(new Error(`EACCES: permission denied, rmdir '${Denied}'`), {
        code: 'EACCES',
      });
    }
    return Real(Target, Options);
  });
  return Real;
}

/** The helper's `rm` ends with `Code`; before it does, `Do` runs. */
function answerHelper(H, Code, Do = () => {}) {
  H.state.autoSpawn = false;
  const Timer = setInterval(() => {
    const Child = H.state.children.find((Each) => !Each.answered);
    if (!Child) return;
    Child.answered = true;
    Do();
    Child.emit('close', Code);
  }, 1);
  return () => clearInterval(Timer);
}

test(
  'a folder this account cannot empty is removed by the helper',
  { skip: HELPER_REMOVES },
  async (t) => {
    const H = await setup({ script: { Elevated: true } });
    const Stuck = path.join(H.scriptFolder, 'cache');
    fs.mkdirSync(Stuck);
    fs.writeFileSync(path.join(Stuck, 'blob'), 'x', 'utf8');
    const Real = denyRemoval(t, Stuck);
    const Stop = answerHelper(H, 0, () => Real(Stuck, { recursive: true, force: true }));
    t.after(Stop);

    await H.Manager.DownloadScripts('127.0.0.1', 1, [H.entry], { Trust: PINNED });

    assert.equal(H.state.spawned.length, 1);
    const Asked = H.state.spawned[0];
    assert.equal(Asked.File, '/bin/rm');
    assert.deepEqual(Asked.Args, ['-rf', '--', fs.realpathSync(H.scriptFolder) + '/cache']);
    assert.deepEqual(Asked.Env, {});
    assert.deepEqual(fs.readdirSync(H.scriptFolder), [FILE]);
  }
);

test('the helper is not asked when there is none', async (t) => {
  for (const Mode of [null, 'native']) {
    const H = await setup({ mode: Mode });
    const Stuck = path.join(H.scriptFolder, 'cache');
    fs.mkdirSync(Stuck);
    denyRemoval(t, Stuck);
    assert.deepEqual(await H._internal.RemoveUnlistedFiles(H.scriptFolder, H.entry.Files), [Stuck]);
    assert.equal(H.state.spawned.length, 0);
    t.mock.restoreAll();
  }
});

test(
  'a removal the helper did not manage is still a failure',
  { skip: HELPER_REMOVES },
  async (t) => {
    const H = await setup();
    const Stuck = path.join(H.scriptFolder, 'cache');
    fs.mkdirSync(Stuck);
    denyRemoval(t, Stuck);
    const Stop = answerHelper(H, 1);
    t.after(Stop);
    assert.deepEqual(await H._internal.RemoveUnlistedFiles(H.scriptFolder, H.entry.Files), [Stuck]);
    assert.equal(H.state.spawned.length, 1);
  }
);

test('the helper is never asked to remove anything outside the scripts folder', async (t) => {
  const H = await setup();
  const Outside = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-elevated-outside-'));
  const Target = path.join(Outside, 'victim');
  fs.mkdirSync(Target);
  denyRemoval(t, Target);
  await assert.rejects(H._internal.RemoveTree(Target), /EACCES/);
  // Nor the scripts folder itself, nor something reached through a link out of it.
  const Root = path.dirname(H.scriptFolder);
  assert.equal(H._internal.ResolveInsideScriptsDirectory(Root), null);
  // A junction on Windows: the link to a folder any account may make there.
  fs.symlinkSync(Outside, path.join(H.scriptFolder, 'out'), 'junction');
  assert.equal(
    H._internal.ResolveInsideScriptsDirectory(path.join(H.scriptFolder, 'out', 'victim')),
    null
  );
  assert.equal(H.state.spawned.length, 0);
  assert.ok(fs.existsSync(Target));
});

test(
  'deleting every script asks the helper for the one it cannot remove',
  { skip: HELPER_REMOVES },
  async (t) => {
    const H = await setup();
    const Stuck = path.join(H.scriptFolder, 'cache');
    fs.mkdirSync(Stuck);
    // Removing the script's folder fails on what is in it.
    const Real = denyRemoval(t, H.scriptFolder);
    const Stop = answerHelper(H, 0, () => Real(H.scriptFolder, { recursive: true, force: true }));
    t.after(Stop);
    await H.Manager.DeleteScripts();
    assert.deepEqual(H.state.spawned[0].Args.slice(0, 2), ['-rf', '--']);
    assert.deepEqual(fs.readdirSync(path.dirname(H.scriptFolder)), []);
  }
);

test('deleting every script says so when something is left', async (t) => {
  const H = await setup({ mode: null });
  denyRemoval(t, H.scriptFolder);
  await assert.rejects(H.Manager.DeleteScripts(), /Could not delete .*script-1/);
});

test('a file nobody can vouch for is not run as administrator', async () => {
  // The server writes no checksum for a file it could not read.
  const NoSum = await setup({ script: { Files: [{ Path: FILE, Type: 'file', Checksum: null }] } });
  assert.match(await refused(NoSum, SERVER_ELEVATED), /not the ones the server has/);
  // A catalog that lists no files at all describes nothing to check against.
  const NoFiles = await setup({ script: { Files: [] } });
  assert.match(await refused(NoFiles, SERVER_ELEVATED), /not the ones the server has/);
  const Escaping = await setup({
    script: {
      Files: [
        { Path: FILE, Type: 'file', Checksum: Runtime.ChecksumBuffer(Buffer.from(BODY)) },
        { Path: '../outside.sh', Type: 'file', Checksum: 'abc' },
      ],
    },
  });
  assert.match(await refused(Escaping, SERVER_ELEVATED), /not the ones the server has/);
});

test('the file that is started has to be one the catalog vouches for', async () => {
  // The manifest names a file the server no longer has; one of that name is
  // still lying here from an earlier deployment.
  const Other = 'echo something the server does have\n';
  const H = await setup({
    script: {
      Files: [
        { Path: 'other.txt', Type: 'file', Checksum: Runtime.ChecksumBuffer(Buffer.from(Other)) },
      ],
    },
  });
  fs.writeFileSync(path.join(H.scriptFolder, 'other.txt'), Other, 'utf8');
  assert.match(await refused(H, SERVER_ELEVATED), /not the ones the server has/);
});

test("a deployed file that is no longer this account's to write is replaced", async () => {
  // A script that ran as administrator rewrote one of its own files: it is
  // root's now. Read-only stands in for that here.
  const H = await setup();
  fs.chmodSync(H.scriptFile, 0o444);
  assert.throws(() => fs.writeFileSync(H.scriptFile, 'x'), /EACCES|EPERM/);
  H._internal.WriteDeployedFile(H.scriptFile, Buffer.from('#!/bin/sh\necho new\n'));
  assert.equal(fs.readFileSync(H.scriptFile, 'utf8'), '#!/bin/sh\necho new\n');
});

test('an ordinary run makes no such check, as it never has', async () => {
  const H = await setup();
  fs.writeFileSync(H.scriptFile, scriptPrinting('edited-locally'), 'utf8');
  const { result, output } = await H.run({ Elevated: false, Encrypted: true });
  assert.deepEqual(result, [null, true]);
  assert.deepEqual(output, [['stdout', printed('edited-locally')]]);
});

test('no refusal has an em dash in it', async () => {
  const Reasons = [
    await refused(await setup({ mode: null }), SERVER_ELEVATED),
    await refused(await setup(), { Elevated: true, Encrypted: false }),
    await refused(await setup({ trusted: false }), SERVER_ELEVATED),
    await refused(await setup({ script: { Files: [] } }), SERVER_ELEVATED),
  ];
  assert.match(
    await refused(await setup({ encrypted: false, script: { Elevated: true } }), undefined),
    /needs an encrypted connection/
  );
  assert.equal(new Set(Reasons).size, Reasons.length);
  for (const Reason of Reasons) assert.doesNotMatch(Reason, /—/);
});
