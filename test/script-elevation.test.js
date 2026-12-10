// Running a script as administrator (Client 3.32.0+).
//
// Whether a run gets administrator rights is decided here, in one place, for
// every way a script is started (the server, the tray menu, run on launch):
//
//   1. THE SERVER'S WORD WINS. It says with every run whether the script is to
//      run as administrator; only a run it says nothing about (the tray, or a
//      server that predates the setting) goes by what the catalog says.
//   2. NEVER QUIETLY WITHOUT. A script set to run as administrator that cannot
//      be is refused with the reason, not run as an ordinary user: it would
//      fail half way through whatever it was meant to do.
//   3. ONLY WHAT CAME ENCRYPTED. The request, the catalog and the files that
//      will run must all be the pinned server's: on a plain connection anybody
//      on the network could have written any of the three.
//   4. ONLY WHILE ENCRYPTED. Whoever asks (the server, the tray, run on
//      launch) and whatever the request says or leaves out, nothing is given
//      administrator rights unless the client is on an encrypted connection to
//      its server at that moment.
//
// The helper itself is a stand-in here (its own tests are elevation-*.test.js):
// what is checked is what this module asks of it, and when it refuses to.

const test = require('node:test');
const assert = require('node:assert/strict');
const Runtime = require('@showtrak/protocol/runtime');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

const MODULE_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js');
const POSIX = process.platform !== 'win32';
const PLATFORM_KEY =
  process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
const FILE = POSIX ? 'run.sh' : 'run.bat';
const BODY = POSIX ? '#!/bin/sh\necho ran-directly\n' : '@echo ran-directly\r\n';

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
  const mod = loadWithMocks(MODULE_PATH, {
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
  });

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

  return { ...mod, state, entry, scriptFolder, scriptFile, run };
}

const SERVER_ELEVATED = { Elevated: true, Encrypted: true };

// --- Through the helper ---------------------------------------------------------

test('a run the server asks for as administrator is started through the helper', async () => {
  const H = await setup({ variables: { SHOWTRAK_VAR_ROOM: 'Studio 1' } });
  const { result, output } = await H.run(SERVER_ELEVATED, { stdout: 'done as root\n' });

  assert.deepEqual(result, [null, true]);
  assert.equal(H.state.spawned.length, 1);
  const [Request] = H.state.spawned;
  // The same program, arguments, folder and environment an ordinary run gets.
  const Launcher = Runtime.ResolveScriptLauncher(H.scriptFile);
  assert.equal(Request.File, Launcher.command);
  assert.deepEqual(Request.Args, [...Launcher.args, '--flag', 'two words']);
  assert.equal(Request.Cwd, H.scriptFolder);
  assert.equal(Request.Env.SHOWTRAK_VAR_ROOM, 'Studio 1');
  assert.equal(Request.Env.PATH, process.env.PATH);
  // Its output is the run's output.
  assert.deepEqual(output, [['stdout', 'done as root\n']]);
});

test('its failure is reported the way any failed run is', async () => {
  const H = await setup();
  const { result } = await H.run(SERVER_ELEVATED, { code: 5, stderr: 'driver not found\n' });
  assert.deepEqual(result, ['driver not found', false]);

  const Silent = await setup();
  assert.deepEqual((await Silent.run(SERVER_ELEVATED, { code: 7 })).result, [
    'Script exited with code 7.',
    false,
  ]);
});

test('a helper that cannot start the program fails the run with its reason', async () => {
  const H = await setup();
  const Running = H.Manager.Execute('r', 'script-1', undefined, null, null, SERVER_ELEVATED);
  while (H.state.children.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  H.state.children[0].emit(
    'error',
    new Error('sudo wants a password for it: the administrator helper is not installed')
  );
  assert.deepEqual(await Running, [
    'sudo wants a password for it: the administrator helper is not installed',
    false,
  ]);
});

test('its timeout stops it through the helper', async () => {
  const H = await setup({ script: { Timeout: 40 } });
  const Running = H.Manager.Execute('r', 'script-1', undefined, null, null, SERVER_ELEVATED);
  const [Err, Ok] = await Running;
  assert.equal(Ok, false);
  assert.match(Err, /timed out/i);
  assert.deepEqual(H.state.children[0].killed, ['SIGTERM']);
});

test("starting the helper is not counted against the script's own timeout", async () => {
  // The helper may have to be started before it can start the script. A
  // script given 60ms is not failed for that: its clock starts when it does.
  const H = await setup({ script: { Timeout: 60 } });
  H.state.autoSpawn = false;
  let Ended = null;
  const Running = H.Manager.Execute('r', 'script-1', undefined, null, null, SERVER_ELEVATED);
  Running.then((Result) => (Ended = Result));
  while (H.state.children.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(Ended, null, 'still waiting for the helper, well past the 60ms');
  assert.deepEqual(H.state.children[0].killed, []);

  // Now it is running: from here it has its 60ms.
  H.state.children[0].emit('spawn');
  const [Err, Ok] = await Running;
  assert.equal(Ok, false);
  assert.match(Err, /timed out after 0\.1s/);
  assert.deepEqual(H.state.children[0].killed, ['SIGTERM']);
});

test('a helper that never starts the script is given up on', async (t) => {
  const H = await setup();
  H.state.autoSpawn = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Running = H.Manager.Execute('r', 'script-1', undefined, null, null, SERVER_ELEVATED);
  while (H.state.children.length === 0) await settle();
  // Far longer than the script's own 5 seconds: that clock has not started.
  t.mock.timers.tick(39000);
  await settle();
  assert.deepEqual(H.state.children[0].killed, []);
  t.mock.timers.tick(2000);
  const [Err, Ok] = await Running;
  assert.equal(Ok, false);
  assert.equal(Err, 'The administrator helper did not start the script in time.');
  // Told to stop: the broker never starts what was stopped before it began.
  assert.deepEqual(H.state.children[0].killed, ['SIGTERM']);
});

test('quitting the app stops it through the helper too', async () => {
  const H = await setup();
  const Running = H.Manager.Execute('r', 'script-1', undefined, null, null, SERVER_ELEVATED);
  while (H.state.children.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(H.Manager.StopRunningScripts(), 1);
  const [Err, Ok] = await Running;
  assert.equal(Ok, false);
  assert.match(Err, /quitting/);
  assert.deepEqual(H.state.children[0].killed, ['SIGTERM']);
});

// --- Who decides ----------------------------------------------------------------

test("the server's word wins over what the catalog says", { skip: !POSIX }, async () => {
  // The catalog (older than the operator's last change) still says yes.
  const H = await setup({ script: { Elevated: true } });
  const { result } = await H.run({ Elevated: false, Encrypted: true });
  assert.deepEqual(result, [null, true]);
  assert.equal(H.state.spawned.length, 0, 'run from this process, as an ordinary script');

  // And the other way about.
  const Other = await setup({ script: { Elevated: false } });
  await Other.run(SERVER_ELEVATED);
  assert.equal(Other.state.spawned.length, 1);
});

test('a run nobody said anything about goes by the catalog', async () => {
  // The tray menu and run on launch pass no options at all; a server that
  // predates the setting is passed on as "did not say" (null).
  for (const options of [undefined, {}, { Elevated: null, Encrypted: true }]) {
    const H = await setup({ script: { Elevated: true } });
    const { result } = await H.run(options);
    assert.deepEqual(result, [null, true]);
    assert.equal(H.state.spawned.length, 1);
  }
});

test('an ordinary script never goes near the helper', { skip: !POSIX }, async () => {
  for (const options of [undefined, { Elevated: false, Encrypted: true }, { Encrypted: false }]) {
    const H = await setup({ trusted: false });
    const { result, output } = await H.run(options);
    assert.deepEqual(result, [null, true]);
    assert.equal(H.state.spawned.length, 0);
    assert.deepEqual(output, [['stdout', 'ran-directly\n']]);
  }
});

test('a client that itself runs as administrator just runs it', { skip: !POSIX }, async () => {
  // Nothing to ask the helper for, and nothing new to check: everything this
  // client starts has those rights, as it always has.
  const H = await setup({ mode: 'native', trusted: false, script: { Elevated: true } });
  for (const options of [SERVER_ELEVATED, { Elevated: true, Encrypted: false }, undefined]) {
    const { result } = await H.run(options);
    assert.deepEqual(result, [null, true]);
  }
  assert.equal(H.state.spawned.length, 0);
});

// --- Never quietly without --------------------------------------------------------

async function refused(H, options) {
  const { result, output } = await H.run(options);
  assert.equal(result[1], false);
  assert.equal(H.state.spawned.length, 0, 'nothing was asked of the helper');
  assert.deepEqual(output, [], 'and nothing was run without it');
  return result[0];
}

test('refused without the helper, saying so', async () => {
  const H = await setup({ mode: null });
  assert.match(await refused(H, SERVER_ELEVATED), /administrator helper is not installed/);
  const Tray = await setup({ mode: null, script: { Elevated: true } });
  assert.match(await refused(Tray, undefined), /administrator helper is not installed/);
});

test('refused over a connection that is not encrypted', async () => {
  const H = await setup();
  assert.match(await refused(H, { Elevated: true, Encrypted: false }), /encrypted connection/);
});

test('a request that leaves the word out is held to the same rule', async () => {
  // Anybody on the network can send a run over a plain connection, and can
  // leave out how it is to be run. The catalog held (from an encrypted
  // connection, earlier) says as administrator: that is not enough.
  for (const options of [{ Elevated: null, Encrypted: false }, { Encrypted: false }]) {
    const H = await setup({ script: { Elevated: true } });
    assert.match(await refused(H, options), /needs an encrypted connection/);
  }
});

test('refused while the client is not on an encrypted connection, whoever asks', async () => {
  // The catalog arrived encrypted, earlier. The connection since is plain, or
  // down: what the request says of itself changes nothing.
  for (const options of [undefined, {}, SERVER_ELEVATED, { Elevated: null, Encrypted: true }]) {
    const H = await setup({ encrypted: false, script: { Elevated: true } });
    assert.match(await refused(H, options), /needs an encrypted connection/);
    // Encrypted again, with the catalog it had: it runs.
    H.state.encrypted = true;
    assert.deepEqual((await H.run(options)).result, [null, true]);
    assert.equal(H.state.spawned.length, 1);
  }
});

test('until it is told how to find out, the connection counts as not encrypted', async () => {
  const H = await setup({ encrypted: null, script: { Elevated: true } });
  assert.match(await refused(H, SERVER_ELEVATED), /needs an encrypted connection/);
  assert.match(await refused(H, undefined), /needs an encrypted connection/);
});

test('refused when the catalog did not arrive encrypted', async () => {
  // From the tray: which scripts run as administrator is only believed of a
  // catalog that arrived encrypted.
  const Tray = await setup({ trusted: false, script: { Elevated: true } });
  assert.match(await refused(Tray, undefined), /encrypted connection/);

  // From the server, on a connection that has only just become encrypted: the
  // catalog held is still the one from before.
  const Early = await setup({ trusted: false });
  assert.match(await refused(Early, SERVER_ELEVATED), /Try again in a moment/);
  // Once it has arrived, the same run goes ahead.
  await Early.Manager.SetScripts([Early.entry], { Trusted: true });
  assert.deepEqual((await Early.run(SERVER_ELEVATED)).result, [null, true]);
});

test('the trust goes with the catalog it was given to', async () => {
  const H = await setup({ script: { Elevated: true } });
  // The next catalog arrives over a plain connection.
  await H.Manager.SetScripts([H.entry]);
  assert.match(await refused(H, undefined), /encrypted connection/);

  // Removed from this client altogether, there is nothing left to run.
  const Deleted = await setup({ script: { Elevated: true } });
  await Deleted.Manager.DeleteScripts();
  assert.equal(await refused(Deleted, SERVER_ELEVATED), 'Script not found.');
});

// --- Only the server's own files ----------------------------------------------------

test('refused when the file on disk is not the one the server has', async () => {
  // Fetched earlier over a plain connection, or edited since: not what the
  // pinned server's catalog describes.
  const H = await setup();
  fs.writeFileSync(H.scriptFile, `${BODY}echo something-else\n`, 'utf8');
  const Reason = await refused(H, SERVER_ELEVATED);
  assert.match(Reason, /not the ones the server has/);
  assert.match(Reason, /Syncing them again did not put that right/);

  // Put back, it runs.
  fs.writeFileSync(H.scriptFile, BODY, 'utf8');
  assert.deepEqual((await H.run(SERVER_ELEVATED)).result, [null, true]);
});

test('every file of the script is checked, not only the one that is started', async () => {
  const Extra = 'echo helper-library\n';
  const H = await setup({
    script: {
      Files: [
        { Path: FILE, Type: 'file', Checksum: Runtime.ChecksumBuffer(Buffer.from(BODY)) },
        { Path: 'lib', Type: 'directory' },
        {
          Path: 'lib/common.sh',
          Type: 'file',
          Checksum: Runtime.ChecksumBuffer(Buffer.from(Extra)),
        },
      ],
    },
  });
  // Not deployed at all yet.
  assert.match(await refused(H, SERVER_ELEVATED), /not the ones the server has/);
  fs.mkdirSync(path.join(H.scriptFolder, 'lib'));
  fs.writeFileSync(path.join(H.scriptFolder, 'lib', 'common.sh'), 'echo tampered\n', 'utf8');
  assert.match(await refused(H, SERVER_ELEVATED), /not the ones the server has/);
  fs.writeFileSync(path.join(H.scriptFolder, 'lib', 'common.sh'), Extra, 'utf8');
  assert.deepEqual((await H.run(SERVER_ELEVATED)).result, [null, true]);
});

// --- Put right by syncing again ---------------------------------------------------

// What Deploy Scripts does, with nothing to fetch: every listed file is here.
const PINNED = { Certificate: 'PEM', ClientKey: 'key' };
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
  const H = await setup({ resync: deployAgain });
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

test(
  'what the sync brings is judged afresh: a script no longer set to run as administrator just runs',
  { skip: !POSIX },
  async () => {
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
  }
);

test('a script the sync no longer brings is not run at all', async () => {
  const H = await setup({
    resync: async ({ mod }) => mod.Manager.SetScripts([], { Trusted: true }),
  });
  fs.writeFileSync(H.scriptFile, 'echo tampered\n', 'utf8');
  assert.equal(await refused(H, SERVER_ELEVATED), 'Script not found.');
});

test('an ordinary run syncs nothing, whatever is in the folder', { skip: !POSIX }, async () => {
  const H = await setup({ resync: deployAgain });
  fs.writeFileSync(path.join(H.scriptFolder, 'extra.txt'), 'x', 'utf8');
  assert.deepEqual((await H.run({ Elevated: false, Encrypted: true })).result, [null, true]);
  assert.equal(H.state.resyncs, 0);
  assert.ok(fs.existsSync(path.join(H.scriptFolder, 'extra.txt')));
});

// --- Deploying leaves only the server's files ---------------------------------------

test('deploying takes away what the server does not list, and nothing it does', async () => {
  const Lib = 'echo helper-library\n';
  const H = await setup({
    script: {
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

test(
  'a link in the folder is removed as the link it is, never followed',
  { skip: !POSIX },
  async () => {
    const H = await setup();
    const Outside = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-elevated-outside-'));
    fs.writeFileSync(path.join(Outside, 'keep.txt'), 'mine', 'utf8');
    fs.symlinkSync(Outside, path.join(H.scriptFolder, 'link'));
    await H.Manager.DownloadScripts('127.0.0.1', 1, [H.entry], { Trust: PINNED });
    assert.deepEqual(fs.readdirSync(H.scriptFolder), [FILE]);
    assert.equal(fs.readFileSync(path.join(Outside, 'keep.txt'), 'utf8'), 'mine');
  }
);

test('a catalog that lists no files for a script takes nothing away', async () => {
  const H = await setup({ script: { Files: [] } });
  fs.writeFileSync(path.join(H.scriptFolder, 'extra.txt'), 'x', 'utf8');
  await H.Manager.DownloadScripts('127.0.0.1', 1, [H.entry], { Trust: PINNED });
  assert.deepEqual(fs.readdirSync(H.scriptFolder).sort(), ['extra.txt', FILE].sort());
});

test(
  'a name the file system takes for a listed one is that file',
  { skip: process.platform === 'linux' },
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
  { skip: process.platform === 'linux' },
  async () => {
    const H = await setup();
    const Left = await H._internal.RemoveUnlistedScripts(path.dirname(H.scriptFolder), [
      { ...H.entry, ID: 'SCRIPT-1' },
    ]);
    assert.deepEqual(Left, []);
    assert.ok(fs.existsSync(H.scriptFile));
  }
);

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

test('a folder this account cannot empty is removed by the helper', { skip: !POSIX }, async (t) => {
  const H = await setup();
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
});

test('the helper is not asked when there is none', { skip: !POSIX }, async (t) => {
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

test('a removal the helper did not manage is still a failure', { skip: !POSIX }, async (t) => {
  const H = await setup();
  const Stuck = path.join(H.scriptFolder, 'cache');
  fs.mkdirSync(Stuck);
  denyRemoval(t, Stuck);
  const Stop = answerHelper(H, 1);
  t.after(Stop);
  assert.deepEqual(await H._internal.RemoveUnlistedFiles(H.scriptFolder, H.entry.Files), [Stuck]);
  assert.equal(H.state.spawned.length, 1);
});

test(
  'the helper is never asked to remove anything outside the scripts folder',
  { skip: !POSIX },
  async (t) => {
    const H = await setup();
    const Outside = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-elevated-outside-'));
    const Target = path.join(Outside, 'victim');
    fs.mkdirSync(Target);
    denyRemoval(t, Target);
    await assert.rejects(H._internal.RemoveTree(Target), /EACCES/);
    // Nor the scripts folder itself, nor something reached through a link out of it.
    const Root = path.dirname(H.scriptFolder);
    assert.equal(H._internal.ResolveInsideScriptsDirectory(Root), null);
    fs.symlinkSync(Outside, path.join(H.scriptFolder, 'out'));
    assert.equal(
      H._internal.ResolveInsideScriptsDirectory(path.join(H.scriptFolder, 'out', 'victim')),
      null
    );
    assert.equal(H.state.spawned.length, 0);
    assert.ok(fs.existsSync(Target));
  }
);

test(
  'deleting every script asks the helper for the one it cannot remove',
  { skip: !POSIX },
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

test('deleting every script says so when something is left', { skip: !POSIX }, async (t) => {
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

test(
  "a deployed file that is no longer this account's to write is replaced",
  { skip: !POSIX },
  async () => {
    // A script that ran as administrator rewrote one of its own files: it is
    // root's now. Read-only stands in for that here.
    const H = await setup();
    fs.chmodSync(H.scriptFile, 0o444);
    assert.throws(() => fs.writeFileSync(H.scriptFile, 'x'), /EACCES|EPERM/);
    H._internal.WriteDeployedFile(H.scriptFile, Buffer.from('#!/bin/sh\necho new\n'));
    assert.equal(fs.readFileSync(H.scriptFile, 'utf8'), '#!/bin/sh\necho new\n');
  }
);

test('an ordinary run makes no such check, as it never has', { skip: !POSIX }, async () => {
  const H = await setup();
  fs.writeFileSync(H.scriptFile, '#!/bin/sh\necho edited-locally\n', 'utf8');
  const { result, output } = await H.run({ Elevated: false, Encrypted: true });
  assert.deepEqual(result, [null, true]);
  assert.deepEqual(output, [['stdout', 'edited-locally\n']]);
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
