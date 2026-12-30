const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Covers scripts/stage-node-pty.js: what the packaged app keeps of node-pty,
// and the check that stops a client shipping without its terminal binary.

const {
  checkPackagedNodePty,
  findBinary,
  makeHelpersExecutable,
  stageNodePty,
} = require('../scripts/stage-node-pty');

// Why the tests that set the spawn helper's executable bit are skipped on Windows.
const NO_EXECUTABLE_BIT =
  process.platform === 'win32' && 'Windows keeps no executable bit to set or to read back';

function touch(File, Mode = 0o644) {
  fs.mkdirSync(path.dirname(File), { recursive: true });
  fs.writeFileSync(File, 'x', { mode: Mode });
}

// A staged app holding node-pty as it is published, plus (optionally) a build
// from source as `npm ci` leaves it on Linux.
function stage(t, { built = false } = {}) {
  const Build = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-stage-pty-'));
  t.after(() => fs.rmSync(Build, { recursive: true, force: true }));
  const Pty = path.join(Build, 'node_modules', 'node-pty');
  for (const File of [
    'package.json',
    'binding.gyp',
    'lib/index.js',
    'lib/unixTerminal.js',
    'lib/unixTerminal.test.js',
    'lib/worker/conoutSocketWorker.js',
    'src/unix/pty.cc',
    'deps/winpty/README.md',
    'third_party/conpty/1.23/win10-x64/conpty.dll',
    'scripts/prebuild.js',
    'typings/node-pty.d.ts',
    'prebuilds/darwin-arm64/pty.node',
    'prebuilds/darwin-arm64/spawn-helper',
    'prebuilds/darwin-x64/pty.node',
    'prebuilds/darwin-x64/spawn-helper',
    'prebuilds/win32-x64/conpty.node',
    'prebuilds/win32-x64/conpty.pdb',
    'prebuilds/win32-x64/conpty_console_list.node',
    'prebuilds/win32-x64/pty.node',
    'prebuilds/win32-x64/winpty-agent.exe',
    'prebuilds/win32-x64/winpty.dll',
    'prebuilds/win32-x64/winpty.pdb',
    'prebuilds/win32-x64/conpty/conpty.dll',
    'prebuilds/win32-x64/conpty/OpenConsole.exe',
    'prebuilds/win32-arm64/conpty.node',
  ]) {
    touch(path.join(Pty, File));
  }
  if (built) {
    // No spawn-helper: node-pty only builds one on macOS.
    for (const File of [
      'build/Release/pty.node',
      'build/Release/obj.target/pty/src/unix/pty.o',
      'build/Release/.deps/Release/pty.node.d',
      'build/Makefile',
      'node-addon-api/node_addon_api.Makefile',
      'build/config.gypi',
    ]) {
      touch(path.join(Pty, File));
    }
  }
  touch(path.join(Build, 'node_modules', 'node-addon-api', 'napi.h'));
  return { Build, Pty };
}

function tree(Root) {
  const Out = [];
  const walk = (Dir) => {
    for (const Entry of fs.readdirSync(Dir, { withFileTypes: true })) {
      const Full = path.join(Dir, Entry.name);
      if (Entry.isDirectory()) walk(Full);
      else Out.push(path.relative(Root, Full).split(path.sep).join('/'));
    }
  };
  walk(Root);
  return Out.sort();
}

test('a macOS package keeps the library and its own binaries, nothing else', (t) => {
  const { Build, Pty } = stage(t);
  const Found = stageNodePty(Build, 'darwin', 'arm64');
  assert.equal(Found, path.join(Pty, 'prebuilds', 'darwin-arm64'));
  assert.deepEqual(tree(Pty), [
    'lib/index.js',
    'lib/unixTerminal.js',
    'lib/worker/conoutSocketWorker.js',
    'package.json',
    'prebuilds/darwin-arm64/pty.node',
    'prebuilds/darwin-arm64/spawn-helper',
  ]);
  assert.equal(fs.existsSync(path.join(Build, 'node_modules', 'node-addon-api')), false);
});

test(
  'the spawn helper leaves packaging executable, however it arrived',
  { skip: NO_EXECUTABLE_BIT },
  (t) => {
    const { Build, Pty } = stage(t);
    const Helper = path.join(Pty, 'prebuilds', 'darwin-arm64', 'spawn-helper');
    assert.equal(fs.statSync(Helper).mode & 0o111, 0, 'published without the bit');
    stageNodePty(Build, 'darwin', 'arm64');
    assert.equal(fs.statSync(Helper).mode & 0o111, 0o111);
  }
);

test('a Windows package keeps the console host and agent, and drops the debug symbols', (t) => {
  const { Build, Pty } = stage(t);
  stageNodePty(Build, 'win32', 'x64');
  assert.deepEqual(
    tree(Pty).filter((File) => File.startsWith('prebuilds/')),
    [
      'prebuilds/win32-x64/conpty.node',
      'prebuilds/win32-x64/conpty/OpenConsole.exe',
      'prebuilds/win32-x64/conpty/conpty.dll',
      'prebuilds/win32-x64/conpty_console_list.node',
      'prebuilds/win32-x64/pty.node',
      'prebuilds/win32-x64/winpty-agent.exe',
      'prebuilds/win32-x64/winpty.dll',
    ]
  );
});

test('a Linux package ships the build from source, without its working files', (t) => {
  const { Build, Pty } = stage(t, { built: true });
  const Found = stageNodePty(Build, 'linux', 'x64');
  assert.equal(Found, path.join(Pty, 'build', 'Release'));
  assert.deepEqual(tree(Pty), [
    'build/Release/pty.node',
    'lib/index.js',
    'lib/unixTerminal.js',
    'lib/worker/conoutSocketWorker.js',
    'package.json',
  ]);
});

test('packaging stops when there is no binary for the platform', (t) => {
  // Linux where `npm ci` could not build it: there is no prebuilt one to fall back on.
  const { Build } = stage(t);
  assert.throws(
    () => stageNodePty(Build, 'linux', 'x64'),
    /Packaging aborted: node-pty has no pty\.node for linux-x64 .* ship without the Live Terminal/
  );
  const Other = stage(t);
  assert.throws(() => stageNodePty(Other.Build, 'win32', 'ia32'), /no conpty\.node for win32-ia32/);
});

test('packaging stops when the binary is there but its spawn helper is not', (t) => {
  const { Build, Pty } = stage(t);
  fs.rmSync(path.join(Pty, 'prebuilds', 'darwin-arm64', 'spawn-helper'));
  assert.throws(() => stageNodePty(Build, 'darwin', 'arm64'), /spawn-helper is missing/);
});

test('only macOS needs a spawn helper: Linux forks the shell itself', (t) => {
  const { Build, Pty } = stage(t, { built: true });
  assert.equal(fs.existsSync(path.join(Pty, 'build', 'Release', 'spawn-helper')), false);
  assert.doesNotThrow(() => stageNodePty(Build, 'linux', 'arm64'));
});

test('packaging stops when node-pty is not in the app at all', (t) => {
  const Build = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-stage-none-'));
  t.after(() => fs.rmSync(Build, { recursive: true, force: true }));
  assert.throws(
    () => stageNodePty(Build, 'darwin', 'arm64'),
    /node-pty is missing|is missing\. The Live Terminal/
  );
});

test('a build from source is preferred over a prebuilt binary, as node-pty itself does', (t) => {
  const { Pty } = stage(t, { built: true });
  touch(path.join(Pty, 'prebuilds', 'linux-x64', 'pty.node'));
  assert.equal(findBinary(Pty, 'linux', 'x64'), path.join(Pty, 'build', 'Release'));
  assert.equal(findBinary(Pty, 'darwin', 'arm64'), path.join(Pty, 'build', 'Release'));
  assert.equal(findBinary(Pty, 'win32', 'arm64'), path.join(Pty, 'prebuilds', 'win32-arm64'));
  assert.equal(findBinary(Pty, 'win32', 'ia32'), null);
});

test(
  'every spawn helper found is made executable, and counted once',
  { skip: NO_EXECUTABLE_BIT },
  (t) => {
    const { Pty } = stage(t, { built: true });
    assert.equal(makeHelpersExecutable(Pty), 2);
    assert.equal(makeHelpersExecutable(Pty), 0);
  }
);

test('the installed node-pty has a binary this script would ship for macOS and Windows', () => {
  // The prebuilt binaries are what macOS and Windows releases carry; if a
  // node-pty update stops publishing one, releases for it would stop too.
  const Installed = path.dirname(require.resolve('node-pty/package.json'));
  for (const [Platform, Arch] of [
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['win32', 'x64'],
    ['win32', 'arm64'],
  ]) {
    assert.ok(
      fs.existsSync(
        path.join(
          Installed,
          'prebuilds',
          `${Platform}-${Arch}`,
          Platform === 'win32' ? 'conpty.node' : 'pty.node'
        )
      ),
      `${Platform}-${Arch}`
    );
  }
});

// A finished app: what is not next to the archive is inside it, and not in here.
function finished(t, Platform, Files) {
  const Output = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-packaged-pty-'));
  t.after(() => fs.rmSync(Output, { recursive: true, force: true }));
  const Resources =
    Platform === 'darwin'
      ? path.join(Output, 'ShowTrak Client.app', 'Contents', 'Resources')
      : path.join(Output, 'resources');
  touch(path.join(Resources, 'app.asar'));
  const Pty = path.join(Resources, 'app.asar.unpacked', 'node_modules', 'node-pty');
  for (const [File, Mode] of Files) touch(path.join(Pty, File), Mode);
  return { Output, Pty };
}

test('a finished app with everything next to its archive passes', (t) => {
  const Linux = finished(t, 'linux', [['package.json'], ['build/Release/pty.node']]);
  assert.equal(
    checkPackagedNodePty(Linux.Output, 'linux', 'x64'),
    path.join(Linux.Pty, 'build', 'Release')
  );
  const Windows = finished(t, 'win32', [['package.json'], ['prebuilds/win32-x64/conpty.node']]);
  checkPackagedNodePty(Windows.Output, 'win32', 'x64');
});

test(
  'a finished macOS app needs the spawn helper, and one that can be run',
  { skip: NO_EXECUTABLE_BIT },
  (t) => {
    const Binary = 'prebuilds/darwin-arm64/pty.node';
    const Helper = 'prebuilds/darwin-arm64/spawn-helper';
    const Check = (Files) =>
      checkPackagedNodePty(finished(t, 'darwin', Files).Output, 'darwin', 'arm64');
    Check([['package.json'], [Binary], [Helper, 0o755]]);
    assert.throws(() => Check([['package.json'], [Binary]]), /spawn-helper is missing/);
    assert.throws(
      () => Check([['package.json'], [Binary], [Helper, 0o644]]),
      /spawn-helper cannot be run/
    );
  }
);

test('a finished app with only the binary next to its archive is refused', (t) => {
  // What a build below a dot folder comes to: another rule unpacks every `.node` file.
  const { Output } = finished(t, 'darwin', [['prebuilds/darwin-arm64/pty.node']]);
  assert.throws(() => checkPackagedNodePty(Output, 'darwin', 'arm64'), /package\.json is missing/);
});
