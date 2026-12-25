// A script that starts a program and exits has worked - for real.
//
// This is what show scripts are for: a batch file that does
// `start "" "C:\Program Files\App\app.exe"`, a shell script that does `app &`.
// The program inherits the script's output and holds it open for as long as it
// runs, and a run that waited for that output to close was reported as
// "Script timed out after 15s." although the script had exited 0 within a
// second. (script-ends-with-its-process.test.js has every order of events,
// with a stand-in process.)
//
// Here the scripts and the program are real, on every system the tests run
// on: a .sh run by /bin/sh on macOS and Linux, a .bat run by cmd.exe on
// Windows. Checked each time:
//
//   - the run ends about when the script does, not at its Timeout, with what
//     the script's exit code says;
//   - the program is still running afterwards;
//   - told to, it then writes more than a pipe can hold to the output it
//     inherited, and gets all of it written: so that output is still open and
//     still being read. Closed, it would end the program on the spot (a write
//     to a closed pipe stops most programs); left unread, the write would
//     never finish;
//   - none of that is reported as the script's output;
//   - told to, the program ends by itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const Runtime = require('@showtrak/protocol/runtime');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const { createHarness } = require('./helpers/elevation-broker-harness');

const MODULE_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js');
const WINDOWS = process.platform === 'win32';
const PLATFORM_KEY = WINDOWS ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
const FILE = WINDOWS ? 'run.bat' : 'run.sh';

// The script's Timeout, which no run here may come near, and what "about when
// the script does" allows on a slow machine: the script itself takes a
// fraction of a second, and its output is waited for a quarter of one.
const TIMEOUT_MS = 30_000;
const PROMPT_MS = 5_000;
// What the program writes later, to each of the two streams: more than a pipe
// holds on any system (a few hundred KB at the very most).
const WRITTEN_LATER = 10 * 2 ** 16;
const WAIT_MS = 15_000;

// The program a Windows batch file starts: node, running this. It records its
// process id, writes when `write-now` appears, and ends when `release` does.
// After half a minute it gives up, so a failed test leaves nothing running
// for long.
const PROGRAM_JS = `
const fs = require('fs');
const Block = 'x'.repeat(${WRITTEN_LATER}) + '\\n';
const failed = (Err) => fs.writeFileSync('write-failed', String((Err && Err.message) || Err));
const when = (File, Then) => {
  const Timer = setInterval(() => {
    if (!fs.existsSync(File)) return;
    clearInterval(Timer);
    Then();
  }, 20);
};
setTimeout(() => process.exit(9), 30000).unref();
process.stdout.on('error', failed);
process.stderr.on('error', failed);
fs.writeFileSync('started.pid', String(process.pid));
when('write-now', () => {
  let Left = 2;
  const written = (Err) => {
    if (Err) failed(Err);
    else if (--Left === 0) fs.writeFileSync('wrote', 'yes');
  };
  process.stdout.write(Block, written);
  process.stderr.write(Block, written);
});
when('release', () => {
  fs.writeFileSync('ended', 'yes');
  process.exit(0);
});
`;

/**
 * The script for this system. It starts the program, says so, and exits with
 * `code` (after `said` on stderr, if any).
 *
 * macOS and Linux: the program is a part of the script itself, left running in
 * the background, and does its own writing (printf is the shell's own). A
 * write to a closed pipe ends it without a word (SIGPIPE), as it does most
 * programs.
 *
 * Windows: `start` and node. With /b the program shares the batch file's
 * hidden console and writes to the output the batch file was given; without it
 * (`ownConsole`) the program gets a console of its own, as with a plain
 * `start "" app.exe`, and still inherits the pipes behind that output.
 */
function scriptFor({ code = 0, said = '', ownConsole = false } = {}) {
  if (WINDOWS) {
    return [
      '@echo off',
      `start "" ${ownConsole ? '' : '/b '}"${process.execPath}" program.js`,
      'echo show started',
      said ? `echo ${said} 1>&2` : 'rem nothing to say',
      `exit /b ${code}`,
      '',
    ].join('\r\n');
  }
  return [
    '#!/bin/sh',
    '(',
    // Ten characters, doubled sixteen times: WRITTEN_LATER of them.
    '  block=xxxxxxxxxx',
    '  doubled=0',
    '  while [ "$doubled" -lt 16 ]; do block="$block$block"; doubled=$((doubled + 1)); done',
    '  tries=0',
    '  until [ -f write-now ] || [ "$tries" -ge 300 ]; do sleep 0.1; tries=$((tries + 1)); done',
    `  printf '%s\\n' "$block"`,
    `  printf '%s\\n' "$block" >&2`,
    '  echo yes > wrote',
    '  tries=0',
    '  until [ -f release ] || [ "$tries" -ge 300 ]; do sleep 0.1; tries=$((tries + 1)); done',
    '  echo yes > ended',
    ') &',
    'echo $! > started.pid',
    'echo show started',
    said ? `echo "${said}" >&2` : ': nothing to say',
    `exit ${code}`,
    '',
  ].join('\n');
}

function isAlive(Pid) {
  try {
    process.kill(Pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(Check, What, Ms = WAIT_MS) {
  const Deadline = Date.now() + Ms;
  while (!Check()) {
    if (Date.now() > Deadline) throw new Error(`Timed out waiting for ${What}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * A ScriptManager holding one script, `script-1`, whose file starts the
 * program. `elevation` stands in for Modules/Elevation; the catalog and the
 * connection count as encrypted, so a run may be asked for as administrator.
 */
async function setup(t, script, elevation = { Manager: { Mode: () => null } }) {
  const scriptsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-started-scripts-'));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-started-profile-'));
  const folder = path.join(scriptsDir, 'script-1');
  fs.mkdirSync(folder);
  const Files = { [FILE]: scriptFor(script), ...(WINDOWS ? { 'program.js': PROGRAM_JS } : {}) };
  for (const [Name, Content] of Object.entries(Files)) {
    fs.writeFileSync(path.join(folder, Name), Content, 'utf8');
  }
  t.after(() => {
    for (const Folder of [scriptsDir, profileDir]) {
      fs.rmSync(Folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  const { Manager } = loadWithMocks(MODULE_PATH, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../AppData': {
      Manager: { GetScriptsDirectory: () => scriptsDir, GetProfileDirectory: () => profileDir },
    },
    '../Variables': { Manager: { GetEnvironment: () => ({}) } },
    '../Elevation': elevation,
    '@showtrak/protocol/runtime': Runtime,
  });
  Manager.UseConnection(() => true);
  await Manager.SetScripts(
    [
      {
        ID: 'script-1',
        Name: 'Start the show',
        isEnabled: true,
        Timeout: TIMEOUT_MS,
        Platforms: { [PLATFORM_KEY]: FILE },
        Files: Object.entries(Files).map(([Name, Content]) => ({
          Path: Name,
          Type: 'file',
          Checksum: Runtime.ChecksumBuffer(Buffer.from(Content)),
        })),
      },
    ],
    { Trusted: true }
  );
  return { Manager, folder };
}

/**
 * Run the script and follow the program it started to its end. Answers the
 * run's result and what was reported of its console. `writes: false` for a
 * program whose own output is not the script's (see `ownConsole`).
 */
async function runAndFollow(Manager, folder, { options = {}, writes = true } = {}) {
  const at = (Name) => path.join(folder, Name);
  const exists = (Name) => fs.existsSync(at(Name));
  const Reported = [];
  let Pid = 0;
  try {
    const Began = Date.now();
    const result = await Manager.Execute(
      'r',
      'script-1',
      undefined,
      null,
      (Stream, Text) => Reported.push([Stream, Text]),
      options
    );
    const Took = Date.now() - Began;
    assert.ok(Took < PROMPT_MS, `the run took ${Took} ms: it waited for the program it started`);

    await waitFor(
      () => exists('started.pid') && fs.readFileSync(at('started.pid'), 'utf8').trim(),
      'the program to say it is running'
    );
    Pid = Number(fs.readFileSync(at('started.pid'), 'utf8'));
    assert.equal(isAlive(Pid), true, 'the program the script started was stopped with it');

    const output = Reported.map(([, Text]) => Text).join('');
    if (writes) {
      fs.writeFileSync(at('write-now'), '');
      await waitFor(
        () => exists('wrote') || exists('write-failed') || !isAlive(Pid),
        'the program to have written to the output it inherited'
      );
      const WriteError = exists('write-failed')
        ? fs.readFileSync(at('write-failed'), 'utf8')
        : null;
      assert.equal(WriteError, null, 'the program could not write to the output it inherited');
      assert.equal(exists('wrote'), true, 'the program was ended by writing to its output');
      assert.equal(isAlive(Pid), true, 'the program did not survive writing to its output');
      assert.equal(
        Reported.map(([, Text]) => Text).join(''),
        output,
        "what the program wrote was reported as the script's output"
      );
    }

    fs.writeFileSync(at('release'), '');
    await waitFor(() => exists('ended'), 'the program to end by itself');
    await waitFor(() => !isAlive(Pid), 'the program to have gone');
    return { result, output };
  } finally {
    // Whatever went wrong, nothing is left running: it is told to get on and
    // end, and stopped if it does not.
    fs.writeFileSync(at('write-now'), '');
    fs.writeFileSync(at('release'), '');
    if (Pid) {
      await waitFor(() => !isAlive(Pid), 'the program to have gone', 5000).catch(() => {
        try {
          process.kill(Pid, 'SIGKILL');
        } catch {
          // Gone in the meantime.
        }
      });
    }
  }
}

const printed = (Line) => (WINDOWS ? `${Line}\r\n` : `${Line}\n`);

test('a script that starts a program and exits 0 has worked, about when it exits', async (t) => {
  const { Manager, folder } = await setup(t);
  const { result, output } = await runAndFollow(Manager, folder);
  assert.deepEqual(result, [null, true]);
  assert.equal(output, printed('show started'));
});

test('one that exits with a failure code has failed with it, not timed out', async (t) => {
  const { Manager, folder } = await setup(t, { code: 3, said: 'QLab workspace not found' });
  const { result } = await runAndFollow(Manager, folder);
  assert.deepEqual(result, ['QLab workspace not found', false]);

  const Silent = await setup(t, { code: 4 });
  assert.deepEqual((await runAndFollow(Silent.Manager, Silent.folder)).result, [
    'Script exited with code 4.',
    false,
  ]);
});

test(
  'a batch file whose `start` gives the program a console of its own has worked too',
  { skip: WINDOWS ? false : 'a batch file and `start`: Windows only' },
  async (t) => {
    // The plain `start "" app.exe`. The program writes to its own console, not
    // to the batch file's output, but inherits the pipes behind that output
    // all the same: that is what held the run until its Timeout.
    const { Manager, folder } = await setup(t, { ownConsole: true });
    const { result, output } = await runAndFollow(Manager, folder, { writes: false });
    assert.deepEqual(result, [null, true]);
    assert.equal(output, printed('show started'));
  }
);

test('run as administrator, through the helper, it has worked about when it exits too', async (t) => {
  // The helper's own loop and the client's end of it, over a real socket
  // (see helpers/elevation-broker-harness.js). The script is the helper's
  // child, so it is the helper that goes on reading the program's output.
  const Harness = createHarness(t);
  const { Manager, folder } = await setup(t, undefined, {
    Manager: { Mode: () => 'helper', SpawnPipe: (Request) => Harness.Broker.SpawnPipe(Request) },
  });
  const { result, output } = await runAndFollow(Manager, folder, {
    options: { Elevated: true, Encrypted: true },
  });
  assert.deepEqual(result, [null, true]);
  assert.equal(output, printed('show started'));
  assert.equal(Harness.Meetings.length, 1, 'the run did not go through the helper');
});
