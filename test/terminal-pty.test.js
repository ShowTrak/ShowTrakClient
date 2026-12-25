const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

// Covers src/Modules/Terminal/pty-loader.ts: finding node-pty on disk in a
// packaged app, the two things that would otherwise break it there, and one
// run of the real thing where the machine has it.

const LOADER_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'Terminal', 'pty-loader.js');
const MANAGER_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'Terminal', 'index.js');
const PACKAGE_DIR = path.dirname(require.resolve('node-pty/package.json'));

const loadLoader = () =>
  loadWithMocks(LOADER_PATH, { '../Logger': { CreateLogger: () => createSilentLogger() } });

test('in a packaged app the real node-pty folder is the one beside the archive', () => {
  const { ResolvePackageDirectory } = loadLoader();
  const Inside = path.join(
    path.sep,
    'opt',
    'App',
    'resources',
    'app.asar',
    'node_modules',
    'node-pty'
  );
  const Beside = path.join(
    path.sep,
    'opt',
    'App',
    'resources',
    'app.asar.unpacked',
    'node_modules',
    'node-pty'
  );
  assert.equal(
    ResolvePackageDirectory(Inside, (File) => File === path.join(Beside, 'package.json')),
    Beside
  );
  // Not unpacked (a build that forgot to): better the archive than nothing.
  assert.equal(
    ResolvePackageDirectory(Inside, () => false),
    Inside
  );
  // Running from source: left alone.
  assert.equal(
    ResolvePackageDirectory(PACKAGE_DIR, () => true),
    PACKAGE_DIR
  );
});

test('macOS and Linux load node-pty as resolved, so its own path rewrite lands on the helper', () => {
  const { PickRequireTarget } = loadLoader();
  const Inside =
    '/Applications/ShowTrak Client.app/Contents/Resources/app.asar/node_modules/node-pty';
  const Beside =
    '/Applications/ShowTrak Client.app/Contents/Resources/app.asar.unpacked/node_modules/node-pty';
  assert.equal(PickRequireTarget('darwin', Inside, Beside), Inside);
  assert.equal(PickRequireTarget('linux', Inside, Beside), Inside);
  // Windows starts a worker thread from a script in the folder: a real file.
  assert.equal(PickRequireTarget('win32', Inside, Beside), Beside);

  // What node-pty then does with its own location (lib/unixTerminal.js). Loaded
  // from the unpacked folder the rewrite would apply twice, and every shell
  // would fail with `posix_spawnp failed`: that is what the choice above avoids.
  const Source = fs.readFileSync(path.join(PACKAGE_DIR, 'lib', 'unixTerminal.js'), 'utf8');
  assert.match(
    Source,
    /helperPath = helperPath\.replace\('app\.asar', 'app\.asar\.unpacked'\);/,
    'node-pty changed how it finds its spawn helper: check PickRequireTarget still holds'
  );
  const helperFrom = (Directory) =>
    path.posix
      .resolve(`${Directory}/lib`, '../prebuilds/darwin-arm64/spawn-helper')
      .replace('app.asar', 'app.asar.unpacked');
  assert.equal(
    helperFrom(PickRequireTarget('darwin', Inside, Beside)),
    `${Beside}/prebuilds/darwin-arm64/spawn-helper`
  );
  assert.notEqual(helperFrom(Beside), `${Beside}/prebuilds/darwin-arm64/spawn-helper`);
});

test(
  'a spawn helper that lost its executable bit gets it back',
  {
    skip:
      process.platform === 'win32' &&
      'Windows keeps no executable bit, and node-pty starts no spawn helper there',
  },
  (t) => {
    const { EnsureHelperIsExecutable } = loadLoader();
    const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-pty-'));
    t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
    const Prebuilt = path.join(
      Dir,
      'prebuilds',
      `${process.platform}-${process.arch}`,
      'spawn-helper'
    );
    const Built = path.join(Dir, 'build', 'Release', 'spawn-helper');
    for (const Helper of [Prebuilt, Built]) {
      fs.mkdirSync(path.dirname(Helper), { recursive: true });
      fs.writeFileSync(Helper, '#!/bin/sh\n', { mode: 0o644 });
    }
    EnsureHelperIsExecutable(Dir);
    for (const Helper of [Prebuilt, Built]) {
      assert.equal(fs.statSync(Helper).mode & 0o111, 0o111, Helper);
    }
    // Nothing there at all is not an error.
    EnsureHelperIsExecutable(path.join(Dir, 'missing'));
  }
);

test('the node-pty in use still closes a Windows terminal the way the loader patches', () => {
  // AvoidForkOnWindows replaces one private method. If a node-pty update renames
  // it or stops forking, this fails on every platform, not only on Windows.
  const Source = fs.readFileSync(path.join(PACKAGE_DIR, 'lib', 'windowsPtyAgent.js'), 'utf8');
  assert.match(Source, /WindowsPtyAgent\.prototype\._getConsoleProcessList = function/);
  assert.match(Source, /fork\(path\.join\(__dirname, 'conpty_console_list_agent'\)/);
  assert.match(Source, /this\._getConsoleProcessList\(\)\.then/);
  // ProcessesToEnd reads whether the shell has ended from here.
  assert.match(Source, /Object\.defineProperty\(WindowsPtyAgent\.prototype, "exitCode", \{/);
  // LetGoWhenShellEnds: ending the terminal (`kill`) is still what stops the
  // thread that reads its output, and nothing else in node-pty does. If that
  // changes, the terminal may no longer need telling, or need it differently.
  const Kill = Source.slice(
    Source.indexOf('WindowsPtyAgent.prototype.kill = function'),
    Source.indexOf('WindowsPtyAgent.prototype._getConsoleProcessList = function')
  );
  const stops = (Text) => (Text.match(/_conoutSocketWorker\.dispose\(\)/g) || []).length;
  assert.ok(stops(Kill) > 0, 'kill no longer stops the thread');
  assert.equal(stops(Source), stops(Kill), 'something besides kill stops the thread now');
  assert.equal(require('node-pty/package.json').version, '1.1.0');
});

test('closing a Windows terminal ends its shell, and nothing once the shell has ended', () => {
  const { ProcessesToEnd } = loadLoader();
  assert.deepEqual(ProcessesToEnd({ _innerPid: 4321 }), [4321]);
  // Ended, with whatever exit code: its process id may be another program's by now.
  assert.deepEqual(ProcessesToEnd({ _innerPid: 4321, exitCode: 0 }), []);
  assert.deepEqual(ProcessesToEnd({ _innerPid: 4321, exitCode: 5 }), []);
});

/** A terminal that records how it was told to end, and ends when the test says. */
function fakeTerminal() {
  const Listeners = [];
  const Terminal = {
    Ended: [],
    kill(Signal) {
      Terminal.Ended.push(Signal ?? null);
    },
    onExit(Listener) {
      Listeners.push(Listener);
    },
    exit(Event = { exitCode: 0 }) {
      for (const Listener of Listeners) Listener(Event);
    },
  };
  return Terminal;
}

test('a shell that ended by itself has its terminal let go, once', () => {
  const { LetGoWhenShellEnds } = loadLoader();
  const Terminal = fakeTerminal();
  assert.equal(LetGoWhenShellEnds(Terminal), Terminal);
  assert.deepEqual(Terminal.Ended, [], 'not before the shell has ended');
  Terminal.exit({ exitCode: 5 });
  assert.deepEqual(Terminal.Ended, [null]);
  // Whoever held it may still close it afterwards: that is not passed on.
  Terminal.kill();
  assert.deepEqual(Terminal.Ended, [null]);
});

test('a terminal its holder closed is not ended a second time, by the holder or when the shell goes', () => {
  const { LetGoWhenShellEnds } = loadLoader();
  const Terminal = LetGoWhenShellEnds(fakeTerminal());
  Terminal.kill();
  Terminal.kill();
  // Closed twice, a Windows pseudo-console takes the whole program down with it.
  assert.deepEqual(Terminal.Ended, [null]);
  Terminal.exit();
  assert.deepEqual(Terminal.Ended, [null]);
});

test('a close that failed is not taken for one that happened', () => {
  const { LetGoWhenShellEnds } = loadLoader();
  const Terminal = fakeTerminal();
  const Record = Terminal.kill;
  // As node-pty does on Windows when it is given a signal.
  Terminal.kill = (Signal) => {
    if (Signal) throw new Error('Signals not supported on windows.');
    Record(Signal);
  };
  LetGoWhenShellEnds(Terminal);
  assert.throws(() => Terminal.kill('SIGKILL'), /Signals not supported/);
  Terminal.exit();
  assert.deepEqual(Terminal.Ended, [null], 'still let go when the shell went');
});

test('a terminal that cannot be let go does not stop its exit being reported', () => {
  const { LetGoWhenShellEnds } = loadLoader();
  const Terminal = fakeTerminal();
  Terminal.kill = () => {
    throw new Error('already gone');
  };
  LetGoWhenShellEnds(Terminal);
  const Heard = [];
  Terminal.onExit((Event) => Heard.push(Event.exitCode));
  Terminal.exit({ exitCode: 3 });
  assert.deepEqual(Heard, [3]);
});

test('a module that does not load is reported once, not thrown', () => {
  const { LoadPty, SetPtyLoadForTesting } = loadLoader();
  SetPtyLoadForTesting({ Module: null, Error: 'boom' });
  assert.deepEqual(LoadPty(), { Module: null, Error: 'boom' });
  SetPtyLoadForTesting(null);
});

// The real module, where this machine has a binary for it (a Linux install
// without a compiler does not, and the client then offers no terminal).
const { findBinary } = require('../scripts/stage-node-pty');
const HasBinary = !!findBinary(PACKAGE_DIR, process.platform, process.arch);

test(
  'a real shell runs a command and reports its exit code',
  { skip: HasBinary ? false : 'node-pty has no binary on this machine', timeout: 30000 },
  async (t) => {
    const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-terminal-real-'));
    t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
    const { Manager } = loadWithMocks(MANAGER_PATH, {
      '../AppData': { Manager: { GetProfileDirectory: () => Dir } },
      '../Logger': { CreateLogger: () => createSilentLogger() },
      '../Broadcast': { Manager: { emit: () => {}, on: () => {} } },
    });
    // However this test ends, the shell must not outlive it: one left open
    // keeps this file's process alive after its last test.
    t.after(() => Manager.CloseAll('the test is over'));
    // On Windows node-pty reads a terminal's output on a thread of its own.
    const threads = () =>
      process.getActiveResourcesInfo().filter((Name) => Name === 'MessagePort').length;
    const ThreadsBefore = threads();
    const Offer = Manager.Availability(true);
    assert.equal(Offer.Available, true, JSON.stringify(Offer));

    let Output = '';
    const Exit = new Promise((resolve) => {
      const Result = Manager.Open({ SessionID: 'treal1', Cols: 90, Rows: 20 }, true, {
        Output: (ID, Data) => {
          Output += Data;
          Manager.Ack(ID, Data.length);
        },
        Exit: (_ID, Info) => resolve(Info),
      });
      assert.equal(Result.Ok, true, JSON.stringify(Result));
    });
    const Windows = process.platform === 'win32';
    // The arithmetic is the shell's, so the marker is not the echo of the input.
    setTimeout(
      () =>
        Manager.Input('treal1', Windows ? 'echo "ST-$(6*7)-END"\r' : 'echo "ST-$((6*7))-END"\r'),
      1000
    );
    setTimeout(() => Manager.Input('treal1', 'exit 5\r'), 2500);
    const Info = await Exit;
    assert.match(Output, /ST-42-END/);
    assert.deepEqual(Info, { ExitCode: 5, Signal: null, Reason: null });
    assert.equal(Manager.ActiveCount(), 0);

    // The shell ended by itself, and nothing of its terminal is left running.
    // On Windows that thread used to stay for as long as the program did: one
    // more in a client for every `exit` typed, and here a file whose process
    // never ended. node-pty stops it a second after it is told to.
    const Until = Date.now() + 10_000;
    while (threads() > ThreadsBefore && Date.now() < Until) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(threads(), ThreadsBefore, JSON.stringify(process.getActiveResourcesInfo()));
  }
);

test(
  'a running Windows terminal that is told to end twice is ended once',
  {
    skip:
      process.platform !== 'win32'
        ? 'only on Windows does ending a terminal close a pseudo-console'
        : HasBinary
          ? false
          : 'node-pty has no binary on this machine',
    timeout: 30000,
  },
  async () => {
    const Load = loadLoader().LoadPty();
    assert.ok(Load.Module, String(Load.Error));
    const Terminal = Load.Module.spawn(process.env.ComSpec || 'cmd.exe', [], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: os.tmpdir(),
      env: process.env,
    });
    // node-pty holds a request to end a terminal back until its shell has said
    // something.
    await new Promise((resolve) => Terminal.onData(resolve));
    const Exit = new Promise((resolve) => Terminal.onExit(resolve));
    // What the administrator helper does when the client closes a terminal and
    // goes away straight after. Passed on twice, the second closes the
    // pseudo-console a second time, and Windows ends the whole process there
    // and then (exit code 0xC0000374): no test here would fail, this file would
    // simply be gone.
    Terminal.kill();
    Terminal.kill();
    await Exit;
  }
);
