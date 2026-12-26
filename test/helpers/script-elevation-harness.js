const assert = require('node:assert/strict');
const Runtime = require('@showtrak/protocol/runtime');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const { loadWithMocks, createSilentLogger } = require('../test-helpers');

// The ScriptManager (src/Modules/ScriptManager) holding one script with its file
// on disk, for the script-elevation*.test.js files: `setup` loads it with the
// administrator helper as a stand-in that records what it is asked to start,
// and `refused` runs a script that must not run, checking nothing was asked of
// the helper and nothing was run without it.

const MODULE_PATH = path.join(
  __dirname,
  '..',
  '..',
  'dist',
  'Modules',
  'ScriptManager',
  'index.js'
);

const POSIX = process.platform !== 'win32';
const PLATFORM_KEY =
  process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
const FILE = POSIX ? 'run.sh' : 'run.bat';
// A script for this system that prints one line, and what a run of it prints.
const scriptPrinting = (Line) => (POSIX ? `#!/bin/sh\necho ${Line}\n` : `@echo ${Line}\r\n`);
const printed = (Line) => (POSIX ? `${Line}\n` : `${Line}\r\n`);
const BODY = scriptPrinting('ran-directly');

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** What the helper hands back for a program it started: enough of a child process. */
function helperChild() {
  const Child = new EventEmitter();
  Child.stdout = new EventEmitter();
  Child.stderr = new EventEmitter();
  Child.exitCode = null;
  Child.signalCode = null;
  Child.killed = [];
  Child.kill = (Signal) => {
    Child.killed.push(Signal ?? 'SIGTERM');
    return true;
  };
  return Child;
}

/**
 * A ScriptManager holding one script, `script-1`, with its file on disk.
 *
 *   mode       what Elevation.Mode() answers: 'helper', 'native' or null
 *   trusted    whether the catalog arrived over an encrypted connection
 *   encrypted  whether the client is on an encrypted connection right now;
 *              null: nobody has told the module how to find out
 *   script     merged into the catalog entry (e.g. { Elevated: true })
 */
async function setup({
  mode = 'helper',
  trusted = true,
  encrypted = true,
  script = {},
  variables = {},
  // How the scripts are fetched again (see Manager.UseConnection); none unless given.
  resync = null,
} = {}) {
  const scriptsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-elevated-scripts-'));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-elevated-profile-'));
  const scriptFolder = path.join(scriptsDir, 'script-1');
  fs.mkdirSync(scriptFolder, { recursive: true });
  const scriptFile = path.join(scriptFolder, FILE);
  fs.writeFileSync(scriptFile, BODY, 'utf8');

  // autoSpawn: whether the helper reports the program started, a moment later.
  const state = { mode, encrypted, autoSpawn: true, spawned: [], children: [] };
  const mocks = {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../AppData': {
      Manager: {
        GetScriptsDirectory: () => scriptsDir,
        GetProfileDirectory: () => profileDir,
      },
    },
    '../Variables': { Manager: { GetEnvironment: () => variables } },
    '../Elevation': {
      Manager: {
        Mode: () => state.mode,
        SpawnPipe: (Request) => {
          const Child = helperChild();
          state.spawned.push(Request);
          state.children.push(Child);
          // Started, as the helper reports it, a moment later.
          if (state.autoSpawn) setImmediate(() => Child.emit('spawn'));
          return Child;
        },
      },
    },
    // The real checksums: the check of the files on disk is the point.
    '@showtrak/protocol/runtime': Runtime,
  };
  // The module afresh over the same folders: the client started again.
  const restart = () => loadWithMocks(MODULE_PATH, mocks);
  const mod = restart();

  const entry = {
    ID: 'script-1',
    Name: 'Demo',
    isEnabled: true,
    Timeout: 5000,
    Platforms: { [PLATFORM_KEY]: FILE },
    Arguments: { [PLATFORM_KEY]: '--flag "two words"' },
    Files: [{ Path: FILE, Type: 'file', Checksum: Runtime.ChecksumBuffer(Buffer.from(BODY)) }],
    ...script,
  };
  state.resyncs = 0;
  if (encrypted !== null) {
    mod.Manager.UseConnection(
      () => state.encrypted === true,
      resync
        ? async () => {
            state.resyncs += 1;
            await resync({ mod, entry, scriptFolder, scriptFile });
          }
        : null
    );
  }
  await mod.Manager.SetScripts([entry], { Trusted: trusted });

  /** Run it, and end the helper's child (if one was started) with `code`. */
  const run = async (options, { code = 0, stdout = '', stderr = '' } = {}) => {
    const output = [];
    const Running = mod.Manager.Execute(
      'request-1',
      'script-1',
      undefined,
      null,
      (Stream, Text) => output.push([Stream, Text]),
      options
    );
    // Until the helper has been asked for it, or the run has ended without.
    const Before = state.children.length;
    let Ended = false;
    Running.then(
      () => (Ended = true),
      () => (Ended = true)
    );
    while (!Ended && state.children.length === Before) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (state.children.length > Before) {
      const Child = state.children.at(-1);
      await settle();
      if (stdout) Child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) Child.stderr.emit('data', Buffer.from(stderr));
      Child.exitCode = code;
      Child.emit('close', code, null);
    }
    return { result: await Running, output };
  };

  return { ...mod, mod, state, entry, scriptFolder, scriptFile, profileDir, run, restart };
}

const SERVER_ELEVATED = { Elevated: true, Encrypted: true };

/** Run it, refused: the reason it gives, with nothing started, through the helper or not. */
async function refused(H, options) {
  const { result, output } = await H.run(options);
  assert.equal(result[1], false);
  assert.equal(H.state.spawned.length, 0, 'nothing was asked of the helper');
  assert.deepEqual(output, [], 'and nothing was run without it');
  return result[0];
}

// The pinned server's trust, as Deploy Scripts hands it over an encrypted
// connection.
const PINNED = { Certificate: 'PEM', ClientKey: 'key' };

module.exports = {
  BODY,
  FILE,
  PINNED,
  POSIX,
  SERVER_ELEVATED,
  printed,
  refused,
  scriptPrinting,
  settle,
  setup,
};
