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

// This file: runs through the helper, who decides, never quietly without, and
// only the server's own files. Putting files right by syncing again, deploying,
// and what a run as administrator left behind have files of their own
// (script-elevation-sync, -leftovers). The ScriptManager and the stand-in helper
// are set up by test/helpers/script-elevation-harness.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const Runtime = require('@showtrak/protocol/runtime');
const path = require('node:path');
const fs = require('node:fs');

const {
  BODY,
  FILE,
  SERVER_ELEVATED,
  printed,
  refused,
  settle,
  setup,
} = require('./helpers/script-elevation-harness');

// --- Through the helper ---------------------------------------------------------

test('a run the server asks for as administrator is started through the helper', async () => {
  const H = await setup({ variables: { SHOWTRAK_VAR_ROOM: 'Studio 1' } });
  const { result, output } = await H.run(SERVER_ELEVATED, { stdout: 'done as root\n' });

  assert.deepEqual(result, [null, true]);
  assert.equal(H.state.spawned.length, 1);
  const [Request] = H.state.spawned;
  // The same program, arguments, folder and environment an ordinary run gets.
  const Command = Runtime.ResolveScriptCommand(H.scriptFile, ['--flag', 'two words']);
  assert.equal(Request.File, Command.command);
  assert.deepEqual(Request.Args, Command.args);
  assert.equal(Request.Verbatim, Command.verbatim);
  assert.equal(Request.Cwd, H.scriptFolder);
  assert.equal(Request.Env.SHOWTRAK_VAR_ROOM, 'Studio 1');
  // By the name PATH has here: Windows spells it "Path", and the environment
  // handed over is a plain copy, which holds the name as it is spelt.
  const PathName = Object.keys(process.env).find((Name) => Name.toUpperCase() === 'PATH');
  assert.ok(PathName, 'this process has a PATH to hand on');
  assert.equal(Request.Env[PathName], process.env[PathName]);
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

test("the server's word wins over what the catalog says", async () => {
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

test('an ordinary script never goes near the helper', async () => {
  for (const options of [undefined, { Elevated: false, Encrypted: true }, { Encrypted: false }]) {
    const H = await setup({ trusted: false });
    const { result, output } = await H.run(options);
    assert.deepEqual(result, [null, true]);
    assert.equal(H.state.spawned.length, 0);
    assert.deepEqual(output, [['stdout', printed('ran-directly')]]);
  }
});

test('a client that itself runs as administrator just runs it', async () => {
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

// --- A run this client starts itself ------------------------------------------------

test('a run started here says whether the script ever ran', async () => {
  // Refused before anything is started.
  const None = await setup({ mode: null, script: { Elevated: true } });
  assert.deepEqual(await None.Manager.RunHere('tray', 'script-1'), {
    Error:
      'This script is set to run as administrator, and the administrator helper is not installed on this client.',
    Started: false,
  });
  assert.equal(None.state.spawned.length, 0);

  // Asked of a helper that cannot start it.
  const running = async (H) => {
    const Run = H.Manager.RunHere('launch', 'script-1');
    while (H.state.children.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    return { Run, Child: H.state.children[0] };
  };
  const Broken = await setup({ script: { Elevated: true } });
  Broken.state.autoSpawn = false;
  const Never = await running(Broken);
  Never.Child.emit('error', new Error('The administrator helper could not be started'));
  assert.deepEqual(await Never.Run, {
    Error: 'The administrator helper could not be started',
    Started: false,
  });

  // Started, and then failed or finished.
  for (const [Code, Expected] of [
    [5, { Error: 'Script exited with code 5.', Started: true }],
    [0, { Error: null, Started: true }],
  ]) {
    const H = await setup({ script: { Elevated: true } });
    const { Run, Child } = await running(H);
    await settle();
    Child.exitCode = Code;
    Child.emit('close', Code, null);
    assert.deepEqual(await Run, Expected);
  }
});
