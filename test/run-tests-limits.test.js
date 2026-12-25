// scripts/run-tests.js, the script behind `npm test`.
//
// It puts two limits on a run, so that a stuck suite fails in minutes and says
// what was stuck instead of running until the CI job is cancelled: a time limit
// on every test, and a deadline for the whole run that stops the test files
// still running.
//
// Both only do anything on the day something hangs, which is the worst day to
// learn that one of them does not work on that machine: the deadline reads the
// process list with ps on macOS and Linux and with PowerShell on Windows. So
// they are run for real here, against small test files written for the purpose.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RUN_TESTS = path.join(__dirname, '..', 'scripts', 'run-tests.js');
const { DeadlineMs, DescendantsOf, StartedBy, TestArgs, TestFileOf } = require(RUN_TESTS);

/** A folder of test files to run, written from `files` ({ name: source }). */
function suite(files) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-run-tests-'));
  for (const [Name, Source] of Object.entries(files)) {
    fs.writeFileSync(path.join(Dir, Name), Source);
  }
  return Dir;
}

/** Run scripts/run-tests.js in `dir` and resolve with how it ended and what it printed. */
function runTests(dir, args, env = {}) {
  const Env = { ...process.env };
  // This file is itself running under `node --test`, which marks its test
  // processes with this variable; a `node --test` that inherits it takes itself
  // for one of them and runs nothing.
  delete Env.NODE_TEST_CONTEXT;
  // The deadline of the run this file is part of is not the one under test.
  delete Env.SHOWTRAK_TEST_DEADLINE_MS;
  Object.assign(Env, env);
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [RUN_TESTS, ...args],
      // Killed well before this test's own time limit if it does not end.
      { cwd: dir, env: Env, timeout: 45_000, windowsHide: true },
      (Err, Stdout, Stderr) => {
        resolve({ code: Err ? Err.code : 0, signal: Err ? Err.signal : null, Stdout, Stderr });
      }
    );
  });
}

/** Whether a process with this id is running. */
function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilGone(pids, ms = 5000) {
  const Until = Date.now() + ms;
  while (pids.some(isRunning) && Date.now() < Until) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return pids.filter(isRunning);
}

test('a run gets the time limit and the suite unless it names its own', () => {
  assert.deepEqual(TestArgs([]), ['--test', '--test-timeout=60000', 'test/**/*.test.js']);
  assert.deepEqual(TestArgs(['--test-name-pattern=usb']), [
    '--test',
    '--test-timeout=60000',
    '--test-name-pattern=usb',
    'test/**/*.test.js',
  ]);
  // Naming files runs just those.
  assert.deepEqual(TestArgs(['test/x.test.js']), [
    '--test',
    '--test-timeout=60000',
    'test/x.test.js',
  ]);
  // A limit given on the command line is the one that applies.
  assert.deepEqual(TestArgs(['--test-timeout=5']), [
    '--test',
    '--test-timeout=5',
    'test/**/*.test.js',
  ]);
});

test('the deadline is ten minutes unless the environment says otherwise', () => {
  assert.equal(DeadlineMs(undefined), 600_000);
  assert.equal(DeadlineMs(''), 600_000);
  assert.equal(DeadlineMs('2500'), 2500);
  assert.equal(DeadlineMs('0'), 0, '0 turns the deadline off');
  // Nonsense must not turn it off by accident.
  assert.equal(DeadlineMs('soon'), 600_000);
  assert.equal(DeadlineMs('-1'), 600_000);
});

test('the processes a test file started are found through every generation', () => {
  const Table = [
    { Pid: 10, ParentPid: 1, StartedMs: null, Command: 'node --test' },
    { Pid: 11, ParentPid: 10, StartedMs: null, Command: 'node test/a.test.js' },
    { Pid: 12, ParentPid: 11, StartedMs: null, Command: 'sh -c sleep 60' },
    { Pid: 13, ParentPid: 12, StartedMs: null, Command: 'sleep 60' },
    { Pid: 20, ParentPid: 1, StartedMs: null, Command: 'unrelated' },
  ];
  assert.deepEqual(
    DescendantsOf(10, Table, 0).map((Entry) => Entry.Pid),
    [11, 12, 13]
  );
  assert.deepEqual(DescendantsOf(20, Table, 0), []);
});

test('on Windows a process older than the run is not taken for one of its children', () => {
  // Windows leaves the parent's id on a process after the parent has ended, and
  // hands that id to a new process sooner or later. 31 started long before the
  // run whose id it seems to point at.
  const Table = [
    { Pid: 30, ParentPid: 1, StartedMs: 5000, Command: 'node --test' },
    { Pid: 31, ParentPid: 30, StartedMs: 1000, Command: 'node somebody-elses-server.js' },
    { Pid: 32, ParentPid: 30, StartedMs: 5200, Command: 'node test\\a.test.js' },
  ];
  assert.deepEqual(
    StartedBy(30, Table, 5000).map((Entry) => Entry.Pid),
    [32]
  );
});

test('the test file is read off the end of a command line', () => {
  assert.equal(TestFileOf('/usr/bin/node --test-timeout=60000 test/a.test.js'), 'test/a.test.js');
  assert.equal(
    TestFileOf('"C:\\Program Files\\nodejs\\node.exe" --test-timeout=60000 "test\\a.test.js"'),
    'test\\a.test.js'
  );
});

test('a run that passes is left alone', async () => {
  const Dir = suite({ 'passes.test.js': "require('node:test')('passes', () => {});\n" });
  const Run = await runTests(Dir, ['passes.test.js']);

  assert.equal(Run.code, 0, Run.Stdout + Run.Stderr);
  assert.doesNotMatch(Run.Stderr, /was stopped/);
});

test('a test that never finishes fails under its own name', async () => {
  const Dir = suite({
    'never-finishes.test.js': `
      const test = require('node:test');
      test('never finishes', (t) => new Promise(() => {
        // Something has to be open, or node sees that nothing can settle the
        // promise any more and cancels the test at once.
        const Timer = setInterval(() => {}, 1000);
        t.signal.addEventListener('abort', () => clearInterval(Timer));
      }));
      test('runs after it', () => {});
    `,
  });
  const Run = await runTests(Dir, ['--test-timeout=500', 'never-finishes.test.js']);

  assert.equal(Run.code, 1, Run.Stdout + Run.Stderr);
  assert.match(Run.Stdout, /never finishes[^\n]*\n\s*'test timed out after 500ms'/);
  assert.match(Run.Stdout, /pass 1\b/, 'the tests after it still ran');
  assert.doesNotMatch(Run.Stderr, /was stopped/, 'the file ended by itself');
});

test('a file that is still running at the deadline is named and stopped, with what it started', async () => {
  const Dir = suite({
    'passes.test.js': "require('node:test')('passes', () => {});\n",
    'keeps-running.test.js': `
      const test = require('node:test');
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      test('passes, and leaves a timer and a process behind', () => {
        setInterval(() => {}, 1000);
        // It shares this run's output: left alive, it would hold that open and
        // whatever waits for the end of the output would wait with it.
        const Child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'inherit',
        });
        fs.writeFileSync('pids.json', JSON.stringify([process.pid, Child.pid]));
      });
    `,
  });
  const Run = await runTests(Dir, ['keeps-running.test.js', 'passes.test.js'], {
    SHOWTRAK_TEST_DEADLINE_MS: '3000',
  });

  assert.equal(Run.code, 1, Run.Stdout + Run.Stderr);
  assert.equal(Run.signal, null, 'run-tests.js ended by itself');
  assert.match(Run.Stderr, /had not finished after 3 seconds and was stopped/);
  assert.match(Run.Stderr, /Test files still running:\r?\n {2}\S*keeps-running\.test\.js\r?\n/);
  assert.doesNotMatch(Run.Stderr, / {2}\S*passes\.test\.js/, 'only the stuck file is named');
  // What was queued behind the stuck file is still reported.
  assert.match(Run.Stdout, /passes, and leaves a timer and a process behind/);
  assert.match(Run.Stdout, /pass 2\b/);

  const Pids = JSON.parse(fs.readFileSync(path.join(Dir, 'pids.json'), 'utf8'));
  assert.equal(Pids.length, 2);
  assert.deepEqual(await waitUntilGone(Pids), [], 'the file and its child process were stopped');
});
