const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

// The client's memory of what to open for an application.

const KNOWN = path.join(__dirname, '..', 'dist', 'Modules', 'ProcessMonitor', 'known.js');

function load(t, Contents) {
  const Home = fs.mkdtempSync(path.join(os.tmpdir(), 'st-known-'));
  t.after(() => fs.rmSync(Home, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const File = path.join(Home, 'KnownApplications.json');
  if (Contents !== undefined) fs.writeFileSync(File, Contents);
  const Module = loadWithMocks(KNOWN, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../AppData': { Manager: { Initialize() {}, GetProfileDirectory: () => Home } },
  });
  return {
    ...Module,
    File,
    Names: () => JSON.parse(fs.readFileSync(File, 'utf8')).map((A) => A.Name),
  };
}

const app = (Name, Path = `/opt/${Name}`, More = {}) => ({ Name, Source: { Path, ...More } });

test('it is written once for everything learnt in half a minute, and not when nothing is new', (t) => {
  const { Learn, Save, File, _constants } = load(t);
  Learn([app('A')]);
  Learn([app('A'), app('B')]);
  assert.equal(fs.existsSync(File), false);
  t.mock.timers.tick(_constants.WRITE_AFTER_MS);
  assert.equal(JSON.parse(fs.readFileSync(File, 'utf8')).length, 2);
  fs.rmSync(File);
  Learn([app('A'), app('B'), { Name: 'Unknown' }]);
  t.mock.timers.tick(_constants.WRITE_AFTER_MS);
  Save();
  assert.equal(fs.existsSync(File), false);
});

test('two programs under one name do not take turns, and a new one is taken when the old is gone', (t) => {
  const { Learn, Recall } = load(t);
  Learn([app('Show', '/one'), app('Show', '/two')]);
  assert.equal(Recall('show').Path, '/one');
  Learn([app('Show', '/two'), app('Show', '/one')]);
  assert.equal(Recall('show').Path, '/one');
  Learn([app('Show', '/two')]);
  assert.equal(Recall('show').Path, '/two');
});

test('a desktop entry counts first, and is kept when the same program runs without it', (t) => {
  const { Learn, Recall } = load(t);
  Learn([app('python3', '/usr/bin/python3'), app('python3', '/usr/bin/python3', { Entry: '/e' })]);
  assert.equal(Recall('python3').Entry, '/e');
  Learn([app('python3', '/usr/bin/python3')]);
  assert.equal(Recall('python3').Entry, '/e');
});

test('it is bounded: the ones not seen for longest go first, never one seen since the start', (t) => {
  const { Learn, Save, Recall, Names, _constants } = load(
    t,
    JSON.stringify([
      { Name: 'Daily', Path: '/daily' },
      { Name: 'Old', Path: '/old' },
    ])
  );
  Learn([app('Daily', '/daily')]);
  Learn(Array.from({ length: _constants.MAX_KNOWN - 1 }, (_, i) => app(`n${i}`)));
  Save();
  assert.equal(Names().length, _constants.MAX_KNOWN);
  assert.equal(Recall('Old'), null);
  assert.equal(Recall('Daily').Path, '/daily');
});

test('a file that is not one of ours is nothing known', (t) => {
  for (const Contents of ['{', '{}', '[1, null, {"Name":"x"}, {"Path":"/x"}]']) {
    const { Recall } = load(t, Contents);
    assert.equal(Recall('x'), null);
    t.mock.timers.reset();
  }
});
