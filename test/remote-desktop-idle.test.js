const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadRemoteDesktop } = require('./helpers/remote-desktop-harness');

// Remote Desktop costs nothing until it is used: switched off, or on and not in
// use, there is no process, no window, no native code, no timer and no call to the
// capture system. These tests fail when something heavy finds its way into what
// the client loads as it starts, or into what it does when nobody is watching.

const DIST = path.join(__dirname, '..', 'dist');
const MODULE = path.join(DIST, 'Modules', 'RemoteDesktop');

/** What only a session, a still, the Windows service or the guided setup needs. */
const HEAVY = [
  path.join(MODULE, 'source.js'),
  path.join(MODULE, 'still.js'),
  path.join(MODULE, 'still-program.js'),
  path.join(MODULE, 'service.js'),
  path.join(MODULE, 'setup.js'),
  path.join(MODULE, 'host'),
  path.join(DIST, 'remote-desktop-host-main.js'),
  'ws',
];

/**
 * Every module loaded by loading `Entry`: the requires at the start of a line,
 * which is where the compiler puts an import. One inside a function is indented,
 * and is only loaded when the function runs.
 */
function loadedWith(Entry) {
  const Seen = new Set();
  const Queue = [Entry];
  while (Queue.length) {
    const File = Queue.pop();
    if (Seen.has(File)) continue;
    Seen.add(File);
    if (!path.isAbsolute(File)) continue;
    const Imports = fs.readFileSync(File, 'utf8').matchAll(/^\S.*?require\(["']([^"']+)["']\)/gm);
    for (const [, Request] of Imports) {
      if (!Request.startsWith('.')) Queue.push(Request);
      else Queue.push(require.resolve(path.resolve(path.dirname(File), Request)));
    }
  }
  return Seen;
}

const isHeavy = (File) =>
  HEAVY.some((Part) => File === Part || File.startsWith(`${Part}${path.sep}`));

test('the client loads nothing heavy of Remote Desktop when it starts', () => {
  const Loaded = loadedWith(path.join(DIST, 'main.js'));
  // Proof that this follows the imports as far as it says.
  for (const File of ['index.js', 'availability.js', 'machine.js']) {
    assert.ok(Loaded.has(path.join(MODULE, File)), `${File} is loaded at start`);
  }
  assert.ok(Loaded.has('electron') && Loaded.has('socket.io-client'));
  assert.deepEqual([...Loaded].filter(isHeavy), []);
  // And that it would notice.
  const Host = loadedWith(path.join(DIST, 'remote-desktop-host-main.js'));
  assert.ok(Host.has('ws') && [...Host].some(isHeavy));
});

test('nor does anything it does while nobody is watching load it, or start anything', (t) => {
  const Started = [];
  const { Manager, Captures, Sources, watchers } = loadRemoteDesktop(t);
  for (const Name of ['setTimeout', 'setInterval']) {
    t.mock.method(global, Name, () => Started.push(Name));
  }
  t.mock.method(require('node:child_process'), 'spawn', () => Started.push('spawn'));
  for (const Mode of ['control', 'view', 'off']) {
    Manager.SetMode(Mode);
    Manager.Status();
    Manager.Refresh();
    Manager.Availability(true);
    Manager.Availability(false);
    Manager.ActiveCount();
    Manager.Close('nothing');
    Manager.CloseAll('client-disconnected');
    Manager.EndForQuit();
  }
  // Asked for while it is switched off, too.
  Manager.Open({ SessionID: 'r1', Token: 'ab'.repeat(32), Display: { ScreenNumber: 1 } }, {}, {});
  void Manager.Still({ Display: { ScreenNumber: 1 } }, true);
  Manager.ResetPreference();
  assert.deepEqual(Object.keys(require.cache).filter(isHeavy), []);
  assert.deepEqual(Started, []);
  assert.deepEqual(Captures, []);
  assert.deepEqual(Sources, []);
  assert.equal(watchers(), 0);
});

test('the capture host loads nothing of the client itself', () => {
  const Host = loadedWith(path.join(DIST, 'remote-desktop-host-main.js'));
  // Its single instance lock, its log and its tray are the client's.
  for (const File of [
    'main.js',
    'main/tray.js',
    'Modules/Logger/index.js',
    'Modules/AppData/index.js',
  ]) {
    assert.ok(!Host.has(path.join(DIST, File)), File);
  }
});
