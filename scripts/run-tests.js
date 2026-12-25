// `npm test`: node --test over this app's own suite, test/**/*.test.js.
//
// Bare `node --test` runs every file matching its default pattern anywhere
// outside node_modules, which takes in the shared/ submodule too: a spec or
// script there named like a test file would run as one of this app's tests. So
// the suite is named explicitly, unless files are given: `npm test --
// test/x.test.js` runs just those. Options are passed through either way; give
// a value with `=` (--test-name-pattern=foo), or it reads as a file.
//
// Two limits stop a stuck suite from running until the CI job is cancelled:
//
//   1. Every test gets TEST_TIMEOUT_MS (node's --test-timeout), so a test that
//      never finishes fails under its own name. Pass --test-timeout=<ms> to
//      choose another limit.
//   2. The whole run gets a deadline. `node --test` waits for the process of
//      every test file to end, and a process lives for as long as anything it
//      started is still open (a timer, a socket, a child process), even after
//      its last test has passed. The first limit cannot see that. At the
//      deadline the files still running are named and stopped, and the run
//      fails. SHOWTRAK_TEST_DEADLINE_MS sets the deadline; 0 turns it off.
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');

const TEST_TIMEOUT_MS = 60_000;
// The suite takes well under two minutes on the slowest CI runner.
const DEFAULT_DEADLINE_MS = 10 * 60_000;
// How long `node --test` gets to report and end once the stuck files are gone.
const REPORT_GRACE_MS = 15_000;

/** The run's deadline in milliseconds, from what SHOWTRAK_TEST_DEADLINE_MS holds; 0 for none. */
function DeadlineMs(Value) {
  if (Value === undefined || Value === '') return DEFAULT_DEADLINE_MS;
  const Parsed = Number(Value);
  return Number.isFinite(Parsed) && Parsed >= 0 ? Parsed : DEFAULT_DEADLINE_MS;
}

/** What `node` is started with: the limits, the caller's options, then the suite. */
function TestArgs(Args) {
  const NamesFiles = Args.some((Arg) => !Arg.startsWith('-'));
  const SetsTimeout = Args.some((Arg) => Arg.startsWith('--test-timeout'));
  return [
    '--test',
    ...(SetsTimeout ? [] : [`--test-timeout=${TEST_TIMEOUT_MS}`]),
    ...Args,
    ...(NamesFiles ? [] : ['test/**/*.test.js']),
  ];
}

/**
 * Every process on this machine as { Pid, ParentPid, StartedMs, Command }.
 * StartedMs is null where it is not needed (see StartedBy). Empty when the list
 * cannot be read.
 */
function ProcessTable() {
  if (process.platform === 'win32') {
    const Listing = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { $Started = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }; "$($_.ProcessId) $($_.ParentProcessId) $Started $($_.CommandLine)" }',
      ],
      { encoding: 'utf8', timeout: 60_000, windowsHide: true }
    );
    return ParseTable(Listing, /^\s*(\d+)\s+(\d+)\s+(\d+)\s*(.*)$/, true);
  }
  // One -o per column: a header given as `pid=` runs to the end of its argument.
  const Listing = spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'args='], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  return ParseTable(Listing, /^\s*(\d+)\s+(\d+)()\s*(.*)$/, false);
}

function ParseTable(Listing, Row, HasStart) {
  if (Listing.status !== 0 || typeof Listing.stdout !== 'string') return [];
  return Listing.stdout
    .split(/\r?\n/)
    .map((Line) => Row.exec(Line))
    .filter(Boolean)
    .map(([, Pid, ParentPid, Started, Command]) => ({
      Pid: Number(Pid),
      ParentPid: Number(ParentPid),
      StartedMs: HasStart ? Number(Started) : null,
      Command: Command.trim(),
    }));
}

/**
 * The processes in `Table` that `Parent` started, directly. Windows keeps the
 * parent's process id on a process after that parent has ended and its id has
 * gone to a new process, so there a child must also be younger than `SinceMs`,
 * or a stranger would be taken for one.
 */
function StartedBy(Parent, Table, SinceMs) {
  return Table.filter(
    (Entry) =>
      Entry.ParentPid === Parent &&
      Entry.Pid !== Parent &&
      (Entry.StartedMs === null || Entry.StartedMs >= SinceMs)
  );
}

/** Everything `Pid` started, and what those started: parents before children. */
function DescendantsOf(Pid, Table, SinceMs) {
  const Found = [];
  const Queue = [Pid];
  const Seen = new Set(Queue);
  while (Queue.length) {
    for (const Entry of StartedBy(Queue.shift(), Table, SinceMs)) {
      if (Seen.has(Entry.Pid)) continue;
      Seen.add(Entry.Pid);
      Found.push(Entry);
      Queue.push(Entry.Pid);
    }
  }
  return Found;
}

/** The test file a `node --test` child is running: the last word of its command line. */
function TestFileOf(Command) {
  const Last = Command.trim().split(/\s+/).pop() || Command;
  return Last.replace(/^"|"$/g, '');
}

/** "10 minutes", or seconds for the short deadlines the tests of this script use. */
function Duration(Ms) {
  return Ms >= 60_000
    ? `${Math.round(Ms / 6000) / 10} minutes`
    : `${Math.round(Ms / 1000)} seconds`;
}

/**
 * The deadline passed. `node --test` starts one process per test file, so its
 * node children are the files that have not ended. They are stopped, with
 * whatever they started; `node --test` then reports each as failed, prints every
 * result that was queued behind them, and ends on its own. Returns what to say
 * about it once it has.
 */
function StopStuckFiles(Runner, StartedMs, LimitMs) {
  const Table = ProcessTable();
  const Node = path.basename(process.execPath).toLowerCase();
  // A second of slack: the two clocks are read at different moments.
  const SinceMs = StartedMs - 1000;
  const Files = StartedBy(Runner.pid, Table, SinceMs).filter((Entry) =>
    Entry.Command.toLowerCase().includes(Node)
  );
  const Stuck = Files.flatMap((File) => [File, ...DescendantsOf(File.Pid, Table, SinceMs)]);
  console.error(`\nNot finished after ${Duration(LimitMs)}: stopping the test run.`);

  // Children before parents, so that no parent sees a child die and replaces it.
  for (const Entry of Stuck.reverse()) {
    try {
      process.kill(Entry.Pid, 'SIGKILL');
    } catch {
      // It ended in the meantime.
    }
  }
  const Force = setTimeout(() => Runner.kill('SIGKILL'), Files.length ? REPORT_GRACE_MS : 0);
  Force.unref();

  const Explanation = !Table.length
    ? ['The test files still running could not be listed on this machine.']
    : !Files.length
      ? ['No test file was still running: node --test itself had not ended.']
      : [
          'Test files still running:',
          ...Files.map((Entry) => `  ${TestFileOf(Entry.Command)}`),
          'The process of a test file ends when everything it started has ended. A file',
          'whose tests have all reported left something open (a timer, a socket, a child',
          'process): close it in the test. A file with a test that never finishes shows',
          'that test as failed above, by name.',
        ];
  return ['', `The test run had not finished after ${Duration(LimitMs)} and was stopped.`]
    .concat(Explanation)
    .join('\n');
}

function Main() {
  // The electron package fetches its binary (about 100 MB) the first time it is
  // required after an install, which used to happen inside whichever tests
  // loaded it first. Fetched here instead, a slow download is not counted
  // against a test's time limit, and several test files do not each fetch it at
  // the same moment. If it cannot be fetched, the tests that need it say so.
  try {
    require('electron');
  } catch {
    // Left to the tests.
  }

  const StartedMs = Date.now();
  const Runner = spawn(process.execPath, TestArgs(process.argv.slice(2)), { stdio: 'inherit' });

  const LimitMs = DeadlineMs(process.env.SHOWTRAK_TEST_DEADLINE_MS);
  // Set when the deadline stopped the run: what to print last, where a reader looks first.
  let Stopped = null;
  const Deadline = LimitMs
    ? setTimeout(() => {
        Stopped = StopStuckFiles(Runner, StartedMs, LimitMs);
      }, LimitMs)
    : null;

  Runner.on('error', (Err) => {
    if (Deadline) clearTimeout(Deadline);
    console.error(`Could not start node --test: ${Err.message}`);
    process.exitCode = 1;
  });
  Runner.on('exit', (Code) => {
    if (Deadline) clearTimeout(Deadline);
    if (Stopped !== null) console.error(Stopped);
    process.exitCode = Stopped !== null ? 1 : (Code ?? 1);
  });
}

if (require.main === module) Main();

module.exports = { DeadlineMs, DescendantsOf, StartedBy, TestArgs, TestFileOf, TEST_TIMEOUT_MS };
