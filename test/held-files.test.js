// Reading and replacing a state file that another program has open for a moment
// (src/Modules/Utils/held-files.ts). On Windows that fails with EPERM, EACCES or
// EBUSY: a scanner looking at the profile just written was enough to lose what
// was saved, or to have the profile taken for a damaged one and started over.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

const DIST = path.join(__dirname, '..', 'dist', 'Modules');
const HELD_FILES = path.join(DIST, 'Utils', 'held-files.js');

function failing(Code, Times, Do) {
  let Calls = 0;
  const Run = (...Args) => {
    Calls += 1;
    if (Calls <= Times) throw Object.assign(new Error(`${Code}: held`), { code: Code });
    return Do(...Args);
  };
  return Object.assign(Run, { Calls: () => Calls });
}

function onPlatform(t, Platform) {
  const Real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...Real, value: Platform });
  t.after(() => Object.defineProperty(process, 'platform', Real));
}

const loadReplacing = (ReplaceFileSync) =>
  loadWithMocks(HELD_FILES, { '@showtrak/protocol/runtime': { ReplaceFileSync } });

test('on Windows a file held for a moment is replaced once it is let go', (t) => {
  onPlatform(t, 'win32');
  for (const Code of ['EPERM', 'EACCES', 'EBUSY']) {
    const Written = [];
    const Replace = failing(Code, 3, (File, Text) => Written.push([File, Text]));
    loadReplacing(Replace).ReplaceFileSync('a.json', 'new');
    assert.deepEqual(Written, [['a.json', 'new']], Code);
    assert.equal(Replace.Calls(), 4, Code);
  }
});

test('a file that is never let go still fails, after about half a second', (t) => {
  onPlatform(t, 'win32');
  const Replace = failing('EPERM', Infinity);
  const Started = performance.now();
  assert.throws(() => loadReplacing(Replace).ReplaceFileSync('a.json', 'new'), { code: 'EPERM' });
  assert.equal(Replace.Calls(), 7);
  assert.ok(performance.now() - Started >= 450);
});

test('other failures, and other systems, are not waited for', (t) => {
  onPlatform(t, 'win32');
  const Full = failing('ENOSPC', Infinity);
  assert.throws(() => loadReplacing(Full).ReplaceFileSync('a.json', 'new'), { code: 'ENOSPC' });
  assert.equal(Full.Calls(), 1);

  onPlatform(t, 'linux');
  const Denied = failing('EACCES', Infinity);
  assert.throws(() => loadReplacing(Denied).ReplaceFileSync('a.json', 'new'), { code: 'EACCES' });
  assert.equal(Denied.Calls(), 1);
});

test('a profile that another program holds at the start is not taken for a damaged one', async (t) => {
  onPlatform(t, 'win32');
  const Folder = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-held-profile-'));
  const File = path.join(Folder, 'Profile.json');
  const Adopted = {
    UUID: 'uuid-a',
    Adopted: true,
    Server: { IP: '10.0.0.5', Port: 3000 },
    Identity: { Version: 1, Source: 'firmware', Witness: 'a', ResolvedAt: 1 },
  };
  fs.writeFileSync(File, JSON.stringify(Adopted));

  const Read = fs.readFileSync;
  const Held = failing('EBUSY', 2, Read);
  t.mock.method(fs, 'readFileSync', (Name, ...Rest) =>
    Name === File ? Held(Name, ...Rest) : Read(Name, ...Rest)
  );
  const { Manager } = loadWithMocks(path.join(DIST, 'ProfileManager', 'index.js'), {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../AppData': { Manager: { Initialize() {}, GetProfileDirectory: () => Folder } },
    '../Broadcast': { Manager: { emit() {} } },
    '../HardwareIdentity': {
      Manager: {
        Resolve: async () => ({ UUID: 'uuid-a', Source: 'firmware', Witness: 'a' }),
        NicWitness: () => '',
      },
    },
  });
  const Profile = await Manager.GetProfile();
  assert.equal(Profile.UUID, 'uuid-a');
  assert.equal(Profile.Adopted, true, 'still adopted');
  assert.deepEqual(JSON.parse(Read(File, 'utf-8')), Adopted, 'and not rewritten');
});
