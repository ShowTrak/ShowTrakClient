const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

// Covers src/Modules/RemoteDesktop/service.ts: how the Windows desktop service is
// installed and removed, through the administrator helper or with one question
// from Windows, and as the client is uninstalled. Nothing is really run.

const SID = 'S-1-5-21-1-2-3-1001';
const PROGRAM = 'C:\\app\\showtrak-desktop.exe';

function setup(
  t,
  { mode = null, code = 0, own = code, stderr = '', helper = 'works', installed = true } = {}
) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-service-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const Ran = [];
  const World = { installed };
  const answer = (How, File, Args) => {
    if (/whoami/.test(File)) return { Code: 0, Stdout: `"pc\\op","${SID}"`, Stderr: '' };
    const At = Args.indexOf('--certificate-file');
    Ran.push([How, File, Args, At > 0 ? fs.readFileSync(Args[At + 1], 'utf8') : null]);
    const Code = How === 'own rights' ? own : code;
    if (Code === 0 && Args.includes('uninstall')) World.installed = false;
    return { Code, Stdout: '', Stderr: stderr };
  };
  const Service = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'RemoteDesktop', 'service.js'),
    {
      '../AppData': { Manager: { GetProfileDirectory: () => Dir } },
      '../Logger': { CreateLogger: () => createSilentLogger() },
      './program': { FindProgram: () => PROGRAM },
      './service-record': { ReadRecord: () => (World.installed ? {} : null) },
      '../Elevation/system': {
        Run: async (File, Args) => answer('own rights', File, Args),
        RunElevatedWindows: async (Env, File, Args) => answer('asked', File, Args),
      },
      '../Elevation': {
        Manager: {
          Mode: () => mode,
          Refresh: async () => {},
          SpawnPipe: ({ File, Args, Env }) => {
            assert.equal(Env.PATH ?? Env.Path, process.env.PATH ?? process.env.Path);
            const Child = new EventEmitter();
            Child.stderr = new EventEmitter();
            Child.kill = () => Ran.push(['killed']);
            setImmediate(() => {
              if (helper === 'fails') return Child.emit('error', new Error('no helper'));
              if (helper === 'hangs') return undefined;
              const Result = answer('helper', File, Args);
              Child.stderr.emit('data', Buffer.from(Result.Stderr));
              return Child.emit('close', Result.Code);
            });
            return Child;
          },
        },
      },
    }
  );
  return { ...Service, Ran, World, Dir };
}

test('installing names the account that may use it and the one server it is for', async (t) => {
  const { InstallService, Ran, Dir } = setup(t);
  await InstallService('the pinned certificate');
  const [How, File, Args, Certificate] = Ran[0];
  assert.deepEqual([How, File], ['asked', PROGRAM]);
  assert.deepEqual(Args.slice(0, 3), ['service', 'install', '--certificate-file']);
  assert.deepEqual(Args.slice(4), ['--user', SID]);
  assert.equal(Certificate, 'the pinned certificate');
  assert.deepEqual(fs.readdirSync(Dir), [], 'the file handed over is gone again');
});

test('with the administrator helper nobody is asked, unless it does not start', async (t) => {
  const Helped = setup(t, { mode: 'helper' });
  await Helped.InstallService('pem');
  assert.deepEqual(
    Helped.Ran.map(([How]) => How),
    ['helper']
  );
  const Failing = setup(t, { mode: 'helper', helper: 'fails' });
  await Failing.InstallService('pem');
  assert.deepEqual(
    Failing.Ran.map(([How]) => How),
    ['asked']
  );
  const Native = setup(t, { mode: 'native' });
  await Native.InstallService('pem');
  assert.deepEqual(
    Native.Ran.map(([How]) => How),
    ['own rights']
  );
});

test('the service removes itself, and an administrator is only asked when it does not', async (t) => {
  const Args = ['service', 'uninstall'];
  const Alone = setup(t);
  await Alone.RemoveService();
  assert.deepEqual(Alone.Ran, [['own rights', PROGRAM, Args, null]]);
  const Refused = setup(t, { own: 5 });
  await Refused.RemoveService();
  assert.deepEqual(
    Refused.Ran.map(([How]) => How),
    ['own rights', 'asked']
  );
  const Helped = setup(t, { own: 5, mode: 'helper' });
  await Helped.RemoveService();
  assert.deepEqual(
    Helped.Ran.map(([How]) => How),
    ['own rights', 'helper']
  );
});

test('what went wrong is said in words', async (t) => {
  for (const [Options, Why] of [
    [{ code: 1223 }, /Approval was not given/],
    [{ code: 5 }, /administrator rights/],
    [{ code: 1, stderr: 'usage\r\nthe service cannot be made: 1072\r\n' }, /cannot be made: 1072/],
  ]) {
    const { InstallService, Dir } = setup(t, Options);
    await assert.rejects(InstallService('pem'), Why);
    assert.deepEqual(fs.readdirSync(Dir), []);
  }
  const { InstallService, Ran } = setup(t);
  await assert.rejects(InstallService(null), /encrypted connection first/);
  assert.deepEqual(Ran, []);
});

test('uninstalling the client never asks anybody', async (t) => {
  const Alone = setup(t, { mode: 'helper' });
  assert.equal(await Alone.RemoveServiceForUninstall(4000), true);
  assert.deepEqual(
    Alone.Ran.map(([How]) => How),
    ['own rights'],
    'it needs no helper'
  );
  const Helped = setup(t, { mode: 'helper', own: 5 });
  assert.equal(await Helped.RemoveServiceForUninstall(4000), true);
  assert.deepEqual(
    Helped.Ran.map(([How]) => How),
    ['own rights', 'helper']
  );
  const Refused = setup(t, { code: 5 });
  assert.equal(await Refused.RemoveServiceForUninstall(4000), false, 'it is still there');
  assert.deepEqual(
    Refused.Ran.map(([How]) => How),
    ['own rights']
  );
  const None = setup(t, { installed: false });
  assert.equal(await None.RemoveServiceForUninstall(4000), true);
  assert.deepEqual(None.Ran, []);
});

test('and does not wait past its limit, nor leave what it started', async (t) => {
  const { RemoveServiceForUninstall, Ran } = setup(t, { mode: 'helper', helper: 'hangs', own: 5 });
  await assert.rejects(RemoveServiceForUninstall(600), /too long/);
  assert.deepEqual(Ran.slice(1), [['killed']]);
});
