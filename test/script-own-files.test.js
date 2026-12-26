// What a deploy takes out of a script's folder when the script does not run as
// administrator: only files this client had put there itself and the server has
// since dropped from the script. Its log, its settings, what it keeps between
// runs, and anything somebody put beside it stay, as in every release before
// 3.32.0. What was put there is recorded in ScriptDeploymentState.json. For a
// script that runs as administrator everything else goes: that is in
// script-elevation-sync.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const Runtime = require('@showtrak/protocol/runtime');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { BODY, FILE, PINNED, setup } = require('./helpers/script-elevation-harness');

const sum = (Text) => Runtime.ChecksumBuffer(Buffer.from(Text));
const file = (Path, Text = BODY) => ({ Path, Type: 'file', Checksum: sum(Text) });
const folder = (Path) => ({ Path, Type: 'directory' });

/** One script whose files are already here, and a deploy of any version of it. */
async function withFiles(Contents = {}) {
  const H = await setup();
  const In = (...Parts) => path.join(H.scriptFolder, ...Parts);
  for (const [Name, Text] of Object.entries(Contents)) {
    fs.mkdirSync(path.dirname(In(Name)), { recursive: true });
    fs.writeFileSync(In(Name), Text, 'utf8');
  }
  const deploy = (Files, Extra = {}, Mod = H.mod) =>
    Mod.Manager.DownloadScripts('127.0.0.1', 1, [{ ...H.entry, ...Extra, Files }], {
      Trust: PINNED,
    });
  const list = () => fs.readdirSync(H.scriptFolder, { recursive: true }).map(String).sort();
  return { ...H, In, deploy, list };
}

test('what a script wrote for itself stays, however often it is deployed', async () => {
  const H = await withFiles({
    'show.log': 'cue 1\n',
    'cache/last-run.json': '{}',
    'settings.local.json': '{"by":"hand"}',
  });
  for (let Time = 0; Time < 3; Time += 1) await H.deploy([file(FILE)]);
  assert.deepEqual(
    H.list(),
    ['cache', path.join('cache', 'last-run.json'), FILE, 'settings.local.json', 'show.log'].sort()
  );
  assert.equal(fs.readFileSync(H.In('show.log'), 'utf8'), 'cue 1\n');
});

test('a file the server dropped from the script goes', async () => {
  const H = await withFiles({ 'old.sh': BODY, 'lib/a.sh': BODY, 'show.log': 'cue 1\n' });
  await H.deploy([file(FILE), file('old.sh'), folder('lib'), file('lib/a.sh')]);
  await H.deploy([file(FILE)]);
  assert.deepEqual(H.list(), [FILE, 'show.log'].sort());
});

test('a folder the server dropped stays while something of the script is in it', async () => {
  const H = await withFiles({ 'lib/a.sh': BODY, 'lib/mine.txt': 'x' });
  await H.deploy([file(FILE), folder('lib'), file('lib/a.sh')]);
  await H.deploy([file(FILE)]);
  assert.deepEqual(H.list(), ['lib', path.join('lib', 'mine.txt'), FILE].sort());
});

test('a folder the catalog only names on the way to a file goes with it', async () => {
  const H = await withFiles({ 'lib/deep/a.sh': BODY });
  await H.deploy([file(FILE), file('lib\\deep\\a.sh')]);
  await H.deploy([file(FILE)]);
  assert.deepEqual(H.list(), [FILE]);
});

test('what was deployed is remembered after the client is started again', async () => {
  const H = await withFiles({ 'old.sh': BODY, 'show.log': 'cue 1\n' });
  await H.deploy([file(FILE), file('old.sh')]);
  const Again = H.restart();
  await H.deploy([file(FILE)], {}, Again);
  assert.deepEqual(H.list(), [FILE, 'show.log'].sort());
});

test('after an upgrade from a release that kept no record, nothing is taken away', async () => {
  const H = await withFiles({ 'old.sh': BODY, 'show.log': 'cue 1\n' });
  fs.writeFileSync(
    path.join(H.profileDir, 'ScriptDeploymentState.json'),
    JSON.stringify({ LastAppliedDeploymentFingerprint: 'abc', UpdatedAt: 1 })
  );
  await H.deploy([file(FILE)]);
  assert.deepEqual(H.list(), [FILE, 'old.sh', 'show.log'].sort());
});

test('a record that is not one is no record', async () => {
  for (const DeployedFiles of [
    null,
    'old.sh',
    ['old.sh'],
    { 'script-1': 'old.sh' },
    { 'script-1': ['old.sh'] },
    { 'script-1': { 'old.sh': 7 } },
    { 'script-1': { 'old.sh': null } },
  ]) {
    const H = await withFiles({ 'old.sh': BODY });
    fs.writeFileSync(
      path.join(H.profileDir, 'ScriptDeploymentState.json'),
      JSON.stringify({ LastAppliedDeploymentFingerprint: 'abc', UpdatedAt: 1, DeployedFiles })
    );
    await H.deploy([file(FILE)]);
    assert.deepEqual(H.list(), [FILE, 'old.sh'].sort(), JSON.stringify(DeployedFiles));
  }
});

test('a file that did not arrive is not taken for one of ours', async () => {
  // The server started to ship a file of a name the script already used for
  // its own, could not deliver it, and dropped it again.
  const H = await withFiles({ 'state.json': '{"mine":true}' });
  await assert.rejects(H.deploy([file(FILE), file('state.json', '{}')]), /state\.json/);
  await H.deploy([file(FILE)]);
  assert.equal(fs.readFileSync(H.In('state.json'), 'utf8'), '{"mine":true}');
});

test('a file the script changed after it arrived is its own by then', async () => {
  const H = await withFiles({ 'settings.json': '{}', 'old.sh': BODY });
  await H.deploy([file(FILE), file('settings.json', '{}'), file('old.sh')]);
  fs.writeFileSync(H.In('settings.json'), '{"volume":3}');
  await H.deploy([file(FILE)]);
  assert.deepEqual(H.list(), [FILE, 'settings.json'].sort());
  // And stays that, whatever it holds later.
  fs.writeFileSync(H.In('settings.json'), '{}');
  await H.deploy([file(FILE)]);
  assert.deepEqual(H.list(), [FILE, 'settings.json'].sort());
});

test('a file the server had no checksum for is not taken away', async () => {
  const H = await withFiles({ 'old.sh': BODY });
  const Unchecked = { ...file('old.sh'), Checksum: null };
  await assert.rejects(H.deploy([file(FILE), Unchecked]), /old\.sh/);
  await H.deploy([file(FILE)]);
  assert.deepEqual(H.list(), [FILE, 'old.sh'].sort());
});

test('a deploy in which a file failed takes nothing away, and the next one still does', async () => {
  const H = await withFiles({ 'old.sh': BODY });
  await H.deploy([file(FILE), file('old.sh')]);
  await assert.rejects(H.deploy([file(FILE), file('../outside.sh')]), /escapes/);
  assert.deepEqual(H.list(), [FILE, 'old.sh'].sort());
  // Remembered through the failure, and through a restart after it.
  await H.deploy([file(FILE)], {}, H.restart());
  assert.deepEqual(H.list(), [FILE]);
});

test('nothing outside the scripts folder is removed, by name or through a link', async () => {
  const Outside = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-own-files-outside-'));
  fs.writeFileSync(path.join(Outside, 'a.sh'), 'keep\n');
  const H = await withFiles({ 'lib/a.sh': 'keep\n' });
  await H.deploy([file(FILE), folder('lib'), file('lib/a.sh', 'keep\n')]);
  // The script put a link where its folder was.
  fs.rmSync(H.In('lib'), { recursive: true });
  fs.symlinkSync(Outside, H.In('lib'), 'junction');
  const Record = path.join(H.profileDir, 'ScriptDeploymentState.json');
  const State = JSON.parse(fs.readFileSync(Record, 'utf8'));
  State.DeployedFiles['script-1'][`../../${path.basename(Outside)}/a.sh`] = sum('keep\n');
  fs.writeFileSync(Record, JSON.stringify(State));
  await H.deploy([file(FILE)], {}, H.restart());
  assert.equal(fs.readFileSync(path.join(Outside, 'a.sh'), 'utf8'), 'keep\n');
});

test(
  'an accented name spelt the other way is still the same file',
  { skip: process.platform !== 'darwin' && 'only macOS takes the two spellings for one name' },
  async () => {
    const One = 'd\u00e9marrer.sh';
    const Two = 'de\u0301marrer.sh';
    for (const Elevated of [false, true]) {
      const H = await withFiles({ [One]: BODY });
      await H.deploy([file(FILE), file(One)], { Elevated });
      await H.deploy([file(FILE), file(Two)], { Elevated });
      assert.ok(fs.existsSync(H.In(One)), `Elevated: ${Elevated}`);
      assert.equal(H.list().length, 2);
    }
  }
);

test('a script named like something every object has is deployed as any other', async () => {
  const H = await withFiles();
  for (const ID of ['constructor', '__proto__', 'toString']) {
    const Folder = path.join(path.dirname(H.scriptFolder), ID);
    fs.mkdirSync(Folder);
    fs.writeFileSync(path.join(Folder, FILE), BODY);
    await H.deploy([file(FILE)], { ID });
    await H.deploy([file(FILE)], { ID });
    assert.deepEqual(fs.readdirSync(Folder), [FILE]);
  }
});

test('set to run as administrator later, its folder is then only what the server has', async () => {
  const H = await withFiles({ 'show.log': 'cue 1\n' });
  await H.deploy([file(FILE)]);
  assert.ok(fs.existsSync(H.In('show.log')));
  await H.deploy([file(FILE)], { Elevated: true });
  assert.deepEqual(H.list(), [FILE]);
});
