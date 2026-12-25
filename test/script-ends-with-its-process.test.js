// A script run ends when the script's own process has ended.
//
// A run used to end only when its output had closed ('close'), and a program
// the script started inherits that output: `start "" app.exe` in a batch file,
// `app &` in a shell script. So a script that started the show and exited
// within a second was reported as "Script timed out after 15s.", although it
// had done its job. What holds now:
//
//   1. THE EXIT ENDS THE RUN, a moment later, with what the exit code says:
//      success for 0, the usual failure for anything else, never "timed out".
//   2. NOTHING THE SCRIPT WROTE IS LOST. Output that arrives in that moment is
//      the run's, and a run whose output closes in it (every run that leaves
//      nothing running) ends there, exactly as it always has.
//   3. WHAT THE SCRIPT STARTED IS LEFT ALONE. Nothing is stopped, and the
//      output it holds is kept open and read, so it can go on writing.
//   4. A SCRIPT STILL RUNNING AT ITS TIMEOUT IS STILL TIMED OUT.
//
// Every way a script is started arrives at the same RunScriptFile, from this
// process or through the administrator helper, so that is what is driven here:
// with a stand-in process, so that every order of events is tried on every
// system. script-started-program.test.js does it with real processes.

const test = require('node:test');
const assert = require('node:assert/strict');
const Runtime = require('@showtrak/protocol/runtime');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const { loadWithMocks, createSilentLogger, withMocks } = require('./test-helpers');
const { SERVER_ELEVATED, setup: setupElevated } = require('./helpers/script-elevation-harness');

const MODULE_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js');
// How long a run waits for its output after the exit (EXIT_GRACE_MS).
const GRACE_MS = 250;

// A few turns of the event loop: time for anything that is going to happen
// without a timer to have happened.
async function turns() {
  for (let Turn = 0; Turn < 5; Turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A process that does what the test tells it, and records what is done to it. */
function standInProcess() {
  const Child = new EventEmitter();
  Child.stdout = new EventEmitter();
  Child.stderr = new EventEmitter();
  Child.exitCode = null;
  Child.signalCode = null;
  Child.signals = [];
  Child.kill = (Signal) => {
    Child.signals.push(Signal || 'SIGTERM');
    return true;
  };
  // What must never be done to output a started program may be holding.
  Child.closed = [];
  for (const Name of ['stdout', 'stderr']) {
    for (const Way of ['destroy', 'pause', 'end']) {
      Child[Name][Way] = () => Child.closed.push(`${Name}.${Way}`);
    }
  }
  // The process ends, the way Node says so.
  Child.exit = (Code, Signal = null) => {
    Child.exitCode = Code;
    Child.signalCode = Signal;
    Child.emit('exit', Code, Signal);
  };
  return Child;
}

/**
 * Start a run of a stand-in process: from this process, or (`helper`) as the
 * administrator helper hands one back. `outcome` settles with how the run
 * ended, `ended()` says whether it has, `output` is what was reported of its
 * console.
 */
function start({ timeout = 15000, helper = false } = {}) {
  const Child = standInProcess();
  const { Manager, _internal } = loadWithMocks(MODULE_PATH, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../AppData': {
      Manager: { GetScriptsDirectory: () => os.tmpdir(), GetProfileDirectory: () => os.tmpdir() },
    },
    '../Variables': { Manager: { GetEnvironment: () => ({}) } },
    '../Elevation': { Manager: { Mode: () => 'helper', SpawnPipe: () => Child } },
    '@showtrak/protocol/runtime': Runtime,
  });
  const output = [];
  let Ended = false;
  const outcome = withMocks({ child_process: { spawn: () => Child } }, () =>
    _internal.RunScriptFile(
      path.join(os.tmpdir(), 'never-run.sh'),
      [],
      null,
      null,
      null,
      timeout,
      (Stream, Text) => output.push([Stream, Text]),
      helper
    )
  ).then(
    (Output) => ['worked', Output],
    (Err) => ['failed', Err.message]
  );
  outcome.then(() => (Ended = true));
  return { Child, Manager, outcome, output, ended: () => Ended };
}

// --- The output closes: the run ends there ------------------------------------

test('a run whose output closes ends there, as it always has', async (t) => {
  // No timer is run in this test: nothing here may need one.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Node says the process has ended and then that its output has closed. The
  // close alone is what a run went by before.
  for (const SaysExit of [true, false]) {
    const Run = start();
    Run.Child.emit('spawn');
    Run.Child.stdout.emit('data', Buffer.from('one\n'));
    if (SaysExit) Run.Child.exit(0);
    // Read after the exit was reported: still the run's, until the close.
    Run.Child.stdout.emit('data', Buffer.from('two\n'));
    Run.Child.emit('close', 0, null);
    assert.deepEqual(await Run.outcome, ['worked', 'one\ntwo\n']);
    assert.deepEqual(Run.output, [
      ['stdout', 'one\n'],
      ['stdout', 'two\n'],
    ]);

    const Failing = start();
    Failing.Child.stderr.emit('data', Buffer.from('QLab workspace not found\n'));
    if (SaysExit) Failing.Child.exit(3);
    Failing.Child.emit('close', 3, null);
    assert.deepEqual(await Failing.outcome, ['failed', 'QLab workspace not found']);
  }
});

test('the close settles the run once: the moment after the exit is called off', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start();
  Run.Child.exit(0);
  t.mock.timers.tick(GRACE_MS - 1);
  Run.Child.stdout.emit('data', Buffer.from('all of it\n'));
  Run.Child.emit('close', 0, null);
  assert.deepEqual(await Run.outcome, ['worked', 'all of it\n']);
  // Nothing is left waiting to end it a second time.
  t.mock.timers.tick(60000);
  await turns();
  assert.equal(Run.Manager.StopRunningScripts(), 0, 'the run was still tracked');
});

// --- The output stays open: the exit ends the run ------------------------------

test('a script that has exited 0 has worked, though its output is still held open', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start();
  Run.Child.emit('spawn');
  Run.Child.stdout.emit('data', Buffer.from('starting the show\n'));
  Run.Child.exit(0);
  await turns();
  assert.equal(Run.ended(), false, 'ended at the exit, before its output could arrive');

  // Its last line, arriving just behind the exit: the run's all the same.
  Run.Child.stdout.emit('data', Buffer.from('show started\n'));
  t.mock.timers.tick(GRACE_MS - 1);
  await turns();
  assert.equal(Run.ended(), false);

  t.mock.timers.tick(1);
  assert.deepEqual(await Run.outcome, ['worked', 'starting the show\nshow started\n']);
  assert.deepEqual(Run.output, [
    ['stdout', 'starting the show\n'],
    ['stdout', 'show started\n'],
  ]);
});

test('a script that has exited with a failure code has failed with it, not timed out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Ways = [
    [[3, null], 'QLab workspace not found\n', 'QLab workspace not found'],
    [[3, null], '', 'Script exited with code 3.'],
    [[null, 'SIGKILL'], '', 'Script was stopped by SIGKILL.'],
  ];
  for (const [[Code, Signal], Said, Expected] of Ways) {
    const Run = start({ timeout: 1000 });
    if (Said) Run.Child.stderr.emit('data', Buffer.from(Said));
    Run.Child.exit(Code, Signal);
    t.mock.timers.tick(GRACE_MS);
    assert.deepEqual(await Run.outcome, ['failed', Expected]);
    // Its Timeout comes and goes: it had ended within it.
    t.mock.timers.tick(5000);
    await turns();
    assert.deepEqual(Run.Child.signals, [], 'a process that had ended was told to stop');
  }
});

test('output that was waiting to be read when the moment is over still counts', async (t) => {
  // The timer only says the moment is over. This app may have been busy while
  // it ran out, with output waiting to be read all the while: that is read in
  // the same turn of the event loop, before the run ends.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start();
  Run.Child.exit(2);
  t.mock.timers.tick(GRACE_MS);
  assert.equal(Run.ended(), false);
  Run.Child.stderr.emit('data', Buffer.from('the reason it failed\n'));
  assert.deepEqual(await Run.outcome, ['failed', 'the reason it failed']);
});

test('what the script started keeps its output: open, read, and not reported', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start();
  Run.Child.stdout.emit('data', Buffer.from('from the script\n'));
  Run.Child.exit(0);
  t.mock.timers.tick(GRACE_MS);
  assert.deepEqual(await Run.outcome, ['worked', 'from the script\n']);

  // The program the script started goes on writing, for hours.
  Run.Child.stdout.emit('data', Buffer.from('from the show\n'));
  Run.Child.stderr.emit('data', Buffer.from('from the show\n'));
  t.mock.timers.tick(60 * 60 * 1000);
  await turns();
  assert.deepEqual(Run.output, [['stdout', 'from the script\n']], 'reported as the run output');
  // Still being read: a pipe nobody reads fills up, and whoever writes to it stops.
  assert.equal(Run.Child.stdout.listenerCount('data'), 1);
  assert.equal(Run.Child.stderr.listenerCount('data'), 1);
  assert.deepEqual(Run.Child.closed, [], 'the output it holds was closed or held back');
  assert.deepEqual(Run.Child.signals, [], 'something was told to stop');

  // Hours later the show ends, and its output closes: not a second result.
  Run.Child.emit('close', 0, null);
  await turns();
  assert.equal(Run.Manager.StopRunningScripts(), 0);
});

// --- Its Timeout --------------------------------------------------------------

test('a script that ends just inside its Timeout is not timed out a moment later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start({ timeout: 300 });
  t.mock.timers.tick(200);
  Run.Child.exit(0);
  // 300 ms after it started: its Timeout, while its output is still awaited.
  t.mock.timers.tick(100);
  await turns();
  assert.equal(Run.ended(), false);
  assert.deepEqual(Run.Child.signals, []);
  t.mock.timers.tick(GRACE_MS - 100);
  assert.deepEqual(await Run.outcome, ['worked', '']);
});

test('a script still running at its Timeout is still timed out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start({ timeout: 1000 });
  Run.Child.emit('spawn');
  Run.Child.stdout.emit('data', Buffer.from('still working\n'));
  t.mock.timers.tick(999);
  await turns();
  assert.equal(Run.ended(), false);
  t.mock.timers.tick(1);
  assert.deepEqual(await Run.outcome, ['failed', 'Script timed out after 1s.']);
  assert.deepEqual(Run.Child.signals, ['SIGTERM'], 'only the script itself is told to stop');

  // It goes when told to. That is not a second result, and nothing more is
  // done to a process that has gone.
  Run.Child.exit(null, 'SIGTERM');
  t.mock.timers.tick(5000);
  await turns();
  assert.deepEqual(Run.Child.signals, ['SIGTERM']);
  assert.deepEqual(Run.output, [['stdout', 'still working\n']]);
});

// --- Quitting -----------------------------------------------------------------

test('quitting just after a script has ended reports how it ended, and stops nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Worked = start();
  Worked.Child.exit(0);
  assert.equal(Worked.Manager.StopRunningScripts(), 1);
  assert.deepEqual(await Worked.outcome, ['worked', '']);
  assert.deepEqual(Worked.Child.signals, []);

  const Failed = start();
  Failed.Child.exit(4);
  Failed.Manager.StopRunningScripts();
  assert.deepEqual(await Failed.outcome, ['failed', 'Script exited with code 4.']);
  assert.deepEqual(Failed.Child.signals, []);

  // One that is still running is stopped, and says so, as before.
  const Running = start();
  Running.Manager.StopRunningScripts();
  assert.deepEqual(await Running.outcome, [
    'failed',
    'Script was stopped because ShowTrak Client is quitting.',
  ]);
  assert.deepEqual(Running.Child.signals, ['SIGTERM']);
});

// --- Through the administrator helper -------------------------------------------

// The helper says when the program it started has ended ('exit') and, apart
// from that, when nothing holds the program's output any more ('close'), and
// has done since its first version. So a run through it ends the same way.

test('through the helper: the exit ends the run, with what its exit code says', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Worked = start({ helper: true, timeout: 300 });
  // The helper has started it: from here it has its 300 ms.
  Worked.Child.emit('spawn');
  t.mock.timers.tick(200);
  Worked.Child.stdout.emit('data', Buffer.from('done as administrator\n'));
  Worked.Child.exit(0);
  // The helper holds a script's output back while this app catches up with
  // what it has sent, so the last of it can arrive behind the exit.
  Worked.Child.stdout.emit('data', Buffer.from('show started\n'));
  // Past its Timeout, with its output still awaited.
  t.mock.timers.tick(100);
  await turns();
  assert.equal(Worked.ended(), false);
  t.mock.timers.tick(GRACE_MS - 100);
  assert.deepEqual(await Worked.outcome, ['worked', 'done as administrator\nshow started\n']);
  // Neither its own Timeout nor the time the helper had to start it counts now.
  t.mock.timers.tick(60000);
  await turns();
  assert.deepEqual(
    Worked.Child.signals,
    [],
    'the helper was asked to stop a program that had ended'
  );

  const Failed = start({ helper: true });
  Failed.Child.emit('spawn');
  Failed.Child.stderr.emit('data', Buffer.from('driver not found\n'));
  Failed.Child.exit(5);
  t.mock.timers.tick(GRACE_MS);
  assert.deepEqual(await Failed.outcome, ['failed', 'driver not found']);
});

test('through the helper: a script still running at its Timeout is still timed out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Run = start({ helper: true, timeout: 300 });
  Run.Child.emit('spawn');
  t.mock.timers.tick(300);
  assert.deepEqual(await Run.outcome, ['failed', 'Script timed out after 0.3s.']);
  assert.deepEqual(Run.Child.signals, ['SIGTERM']);
});

test('through the helper: a helper that stops after the script has ended does not fail it', async (t) => {
  // The connection to the helper is how the output arrives. Lost after the
  // exit was reported, it takes the rest of the output with it and nothing
  // else: how the script ended is already known.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Worked = start({ helper: true });
  Worked.Child.emit('spawn');
  Worked.Child.exit(0);
  Worked.Child.emit('error', new Error('The administrator helper stopped'));
  assert.deepEqual(await Worked.outcome, ['worked', '']);

  const Failed = start({ helper: true });
  Failed.Child.emit('spawn');
  Failed.Child.exit(7);
  Failed.Child.emit('error', new Error('The administrator helper stopped'));
  assert.deepEqual(await Failed.outcome, ['failed', 'Script exited with code 7.']);

  // Lost while the script is still running, the run fails with that, as before.
  const Lost = start({ helper: true });
  Lost.Child.emit('spawn');
  Lost.Child.emit('error', new Error('The administrator helper stopped'));
  assert.deepEqual(await Lost.outcome, ['failed', 'The administrator helper stopped']);
});

test('a run the server asks for as administrator ends with its process too', async () => {
  // The whole way: the decision to use the helper, and the result that goes
  // back to the server. The helper is the stand-in of the script-elevation
  // tests, and the clock is the real one.
  const run = (H) => H.Manager.Execute('r', 'script-1', undefined, null, null, SERVER_ELEVATED);
  // The program the helper has started for that run, once it says it is running.
  const startedBy = async (H) => {
    while (H.state.children.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await turns();
    return H.state.children[0];
  };
  const exit = (Child, Code) => {
    Child.exitCode = Code;
    Child.emit('exit', Code, null);
  };

  // Its Timeout is shorter than the moment its output is given: a script that
  // has ended is not timed out for that.
  const H = await setupElevated({ script: { Timeout: 100 } });
  const Running = run(H);
  const Child = await startedBy(H);
  const Exited = Date.now();
  Child.stdout.emit('data', Buffer.from('done as root\n'));
  exit(Child, 0);
  assert.deepEqual(await Running, [null, true]);
  assert.ok(Date.now() - Exited >= 100, 'the run ended before its Timeout had come round');
  assert.deepEqual(Child.killed, []);

  const Failing = await setupElevated();
  const Failed = run(Failing);
  exit(await startedBy(Failing), 6);
  assert.deepEqual(await Failed, ['Script exited with code 6.', false]);
  assert.deepEqual(Failing.state.children[0].killed, []);
});
