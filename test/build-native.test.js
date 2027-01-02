const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { fakeProgram } = require('./helpers/fake-program');
const { identify, stageNative, versionNote } = require('../scripts/build-native');

// Covers scripts/build-native.js, which puts the native programs into the packaged
// app, as far as that goes without Rust: taking ready-made ones, and refusing to ship
// none or the wrong ones.

const TARGETS = [
  'win32-x64',
  'win32-arm64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64',
];

const namesFor = (Target) =>
  Target.startsWith('win32')
    ? ['showtrak-desktop.exe', 'showtrak-reader.exe']
    : ['showtrak-desktop'];

function setup(t, Programs) {
  const Root = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-native-'));
  const Before = process.env.SHOWTRAK_NATIVE_PREBUILT;
  process.env.SHOWTRAK_NATIVE_PREBUILT = path.join(Root, 'prebuilt');
  t.after(() => {
    if (Before === undefined) delete process.env.SHOWTRAK_NATIVE_PREBUILT;
    else process.env.SHOWTRAK_NATIVE_PREBUILT = Before;
    fs.rmSync(Root, { recursive: true, force: true });
  });
  for (const [Folder, Contents] of Object.entries(Programs)) {
    fs.mkdirSync(path.join(Root, 'prebuilt', Folder), { recursive: true });
    for (const Name of namesFor(Folder)) {
      fs.writeFileSync(path.join(Root, 'prebuilt', Folder, Name), Contents, { mode: 0o644 });
    }
  }
  return path.join(Root, 'resources');
}

test('the programs are put where they can be started, with a note of their version', (t) => {
  const Resources = setup(t, Object.fromEntries(TARGETS.map((Name) => [Name, fakeProgram(Name)])));
  for (const Target of TARGETS) {
    const [Platform, Arch] = Target.split('-');
    const Files = stageNative(Resources, Platform, Arch);
    assert.deepEqual(
      Files,
      namesFor(Target).map((Name) => path.join(Resources, Name))
    );
    for (const File of Files) {
      if (process.platform !== 'win32') assert.equal(fs.statSync(File).mode & 0o111, 0o111);
    }
    const Note = JSON.parse(fs.readFileSync(path.join(Resources, 'showtrak-desktop.json')));
    assert.deepEqual(Note, versionNote());
    assert.match(Note.version, /^\d+\.\d+\.\d+/);
  }
});

test('packaging stops rather than ship without it, and says what to do', (t) => {
  const Resources = setup(t, {});
  assert.throws(
    () => stageNative(Resources, 'win32', 'x64'),
    /no showtrak-desktop for win32-x64.*Install Rust.*without Remote Desktop/
  );
});

test('or without the one that reads for the monitors', (t) => {
  const Resources = setup(t, { 'win32-x64': fakeProgram('win32-x64') });
  fs.rmSync(path.join(process.env.SHOWTRAK_NATIVE_PREBUILT, 'win32-x64', 'showtrak-reader.exe'));
  assert.throws(() => stageNative(Resources, 'win32', 'x64'), /no showtrak-reader for win32-x64/);
});

test('or with one for another system, or something that is no program', (t) => {
  const Resources = setup(t, {
    'darwin-arm64': fakeProgram('darwin-x64'),
    'linux-x64': '#!/bin/sh\necho not a program\n',
    'win32-x64': '',
  });
  assert.throws(
    () => stageNative(Resources, 'darwin', 'arm64'),
    /is for darwin-x64, not for darwin-arm64/
  );
  assert.throws(() => stageNative(Resources, 'linux', 'x64'), /not a program/);
  assert.throws(() => stageNative(Resources, 'win32', 'x64'), /not a program/);
});

test('a real program is recognised for what it is', () => {
  const Known = `${process.platform}-${process.arch}`;
  if (!TARGETS.includes(Known)) return;
  // The node of nodejs.org's own macOS installer is for both processors at once.
  const Universal = fs.readFileSync(process.execPath).readUInt32BE(0) === 0xcafebabe;
  assert.equal(identify(process.execPath), Universal ? null : Known);
});

test('or with one for macOS that looks for a library beside itself', (t) => {
  const Library = Buffer.from('@rpath/libswiftCoreMedia.dylib\0');
  const Resources = setup(t, {
    'darwin-x64': Buffer.concat([fakeProgram('darwin-x64'), Library]),
  });
  assert.throws(() => stageNative(Resources, 'darwin', 'x64'), /not part of macOS/);
});
