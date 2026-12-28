// Scripts started by the command the shared kit gives for them, run for real: what
// a shell makes of a command line is only known by asking it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { ResolveScriptCommand } = require('@showtrak/protocol/runtime');

const WINDOWS = process.platform === 'win32';

function tempDir(t) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-started-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  return Dir;
}

/** Run a script the way the Client and the Server do. */
function run(File, Args, Env = {}) {
  const Command = ResolveScriptCommand(File, Args);
  return spawnSync(Command.command, Command.args, {
    cwd: path.dirname(File),
    windowsHide: true,
    windowsVerbatimArguments: Command.verbatim,
    env: { ...process.env, ...Env },
    encoding: 'utf8',
  });
}

test('a .sh file runs in the shell its first line names', { skip: WINDOWS }, (t) => {
  const File = path.join(tempDir(t), 'run.sh');
  // [[ ]] is bash: dash, which is /bin/sh on Ubuntu, skips the branch and goes on.
  const Body = '[[ -d / ]] && echo "in bash: $1"\nexit 0\n';
  for (const End of ['\n', '\r\n']) {
    fs.writeFileSync(File, `#!/bin/bash${End}${Body}`);
    const { stdout, status } = run(File, ['a b & c']);
    assert.deepEqual([stdout, status], ['in bash: a b & c\n', 0]);
  }
  fs.writeFileSync(File, 'echo plain\n');
  assert.equal(run(File, []).stdout, 'plain\n');
});

test(
  'a batch file starts, with its arguments, whatever is in its path',
  { skip: !WINDOWS },
  (t) => {
    const Dir = tempDir(t);
    const Echo = path.join(Dir, 'echo.js');
    fs.writeFileSync(Echo, 'console.log(JSON.stringify(process.argv.slice(2)))');
    const Env = { NODE_EXE: process.execPath, ECHO_JS: Echo, CUE: 'filled in' };
    const Arguments = [
      [],
      ['one', '--two'],
      ['Act 1', 'C:\\Show Files\\'],
      ['http://127.0.0.1/go?cue=1&fade=2'],
      ['100%', '%CUE%', '%CUE:e=X% z'],
      ['say "hi" now', 'a|b', 'c>d', 'e^f', '!CUE!'],
    ];
    for (const Folder of ['plain', 'Show PC', 'Sound & Light', '100% %CUE%', 'Start (FOH)']) {
      const File = path.join(Dir, Folder, 'my run.bat');
      fs.mkdirSync(path.dirname(File));
      fs.writeFileSync(File, '@"%NODE_EXE%" "%ECHO_JS%" %*\r\n@exit /b 7\r\n');
      for (const Args of Arguments) {
        const { stdout, stderr, status } = run(File, Args, Env);
        assert.deepEqual([stdout.trim(), status], [JSON.stringify(Args), 7], `${File}: ${stderr}`);
      }
    }
  }
);
