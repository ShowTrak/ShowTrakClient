// A deploy fetches every file it is told of, whatever it is called, and deploys that
// overlap end with the newest catalog.
const test = require('node:test');
const assert = require('node:assert/strict');
const Runtime = require('@showtrak/protocol/runtime');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const MODULE_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js');
// `Slow`: file name -> what it does instead of answering, given the response.
async function rig(Files, Delay = {}, Slow = {}) {
  const Asked = [];
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-rs-'));
  const Scripts = path.join(Dir, 's');
  fs.mkdirSync(Scripts);
  const Server = http.createServer((Req, Res) => {
    let Name = '';
    try {
      Name = decodeURIComponent(new URL(Req.url, 'http://x').pathname).slice(1);
    } catch {
      // Express answers 400 to a malformed escape; 404 here, it makes no odds.
    }
    Asked.push(Name);
    if (Slow[Name]) return Slow[Name](Res);
    const Body = Files[Name];
    setTimeout(() => {
      Res.statusCode = Body === undefined ? 404 : 200;
      Res.end(Body);
    }, Delay[Name] || 0);
  });
  await new Promise((R) => Server.listen(0, '127.0.0.1', R));
  const load = () =>
    loadWithMocks(MODULE_PATH, {
      '../Logger': { CreateLogger: () => createSilentLogger() },
      '../AppData': {
        Manager: { GetScriptsDirectory: () => Scripts, GetProfileDirectory: () => Dir },
      },
      '../Broadcast': { Manager: { emit() {}, on() {} } },
    }).Manager;
  const Manager = load();
  const Entry = (ID, Names) => ({
    ID,
    Name: ID,
    isEnabled: true,
    isValid: true,
    Timeout: 5000,
    Platforms: { Linux: 'run.sh', macOS: 'run.sh', Windows: 'run.sh' },
    Arguments: {},
    // `data/` is a folder.
    Files: Names.map((P) =>
      P.endsWith('/')
        ? { Path: P.slice(0, -1), Type: 'directory' }
        : {
            Path: P,
            Type: 'file',
            Checksum: Runtime.ChecksumBuffer(Buffer.from(Files[`${ID}/${P}`])),
          }
    ),
  });
  return {
    Manager,
    // The client started again: the module afresh over the same folders.
    restart: load,
    deploy: (...Entries) =>
      Manager.DownloadScripts('127.0.0.1', Server.address().port, Entries, {}),
    Scripts,
    Entry,
    Asked,
    Port: Server.address().port,
    close: () => {
      Server.closeAllConnections();
      Server.close();
      fs.rmSync(Dir, { recursive: true, force: true });
    },
  };
}

for (const Name of [
  'Scene #1.wav',
  '100%.txt',
  '50%25.txt',
  'ready?.txt',
  'sp ace é.txt',
  'empty.txt',
]) {
  const skip =
    process.platform === 'win32' && Name.includes('?') && 'Windows allows no ? in a file name';
  test(`a script file called "${Name}" is deployed`, { skip }, async () => {
    const R = await rig({
      [`A/run.sh`]: '#!/bin/sh\n',
      [`A/${Name}`]: Name === 'empty.txt' ? '' : 'x',
    });
    try {
      await R.Manager.DownloadScripts('127.0.0.1', R.Port, [R.Entry('A', ['run.sh', Name])]);
      assert.ok(fs.existsSync(path.join(R.Scripts, 'A', Name)));
    } finally {
      R.close();
    }
  });
}

test('an older deploy that finishes last does not undo a newer one', async () => {
  const R = await rig(
    { 'Big/run.sh': 'big', 'Big/zz.bin': 'media', 'New/run.sh': 'new' },
    { 'Big/zz.bin': 600 }
  );
  try {
    // The catalog as it was, with a large file; then that file was taken out
    // of the script and another script was added.
    const Older = R.Manager.DownloadScripts('127.0.0.1', R.Port, [
      R.Entry('Big', ['run.sh', 'zz.bin']),
    ]);
    await new Promise((X) => setTimeout(X, 100));
    await R.Manager.DownloadScripts('127.0.0.1', R.Port, [
      R.Entry('Big', ['run.sh']),
      R.Entry('New', ['run.sh']),
    ]);
    assert.ok(
      fs.existsSync(path.join(R.Scripts, 'New', 'run.sh')),
      'the newer deploy put New here'
    );
    await Older.catch(() => {});
    assert.deepEqual(fs.readdirSync(R.Scripts).sort(), ['Big', 'New']);
  } finally {
    R.close();
  }
});
const pause = (ms) => new Promise((X) => setTimeout(X, ms));

test('an older deploy leaves the files it had not reached to the newer one, and ends as that does', async () => {
  const R = await rig(
    { 'A/a.sh': 'a', 'A/b.sh': 'b', 'A/c.sh': 'c', 'B/run.sh': 'b' },
    { 'A/a.sh': 200, 'B/run.sh': 200 }
  );
  try {
    const Ended = [];
    const Older = R.Manager.DownloadScripts('127.0.0.1', R.Port, [
      R.Entry('A', ['a.sh', 'b.sh', 'c.sh']),
    ]).then(() => Ended.push('older'));
    await pause(80);
    const Missing = R.Entry('B', ['run.sh']);
    Missing.Files.push({ Path: 'gone.sh', Type: 'file', Checksum: 'x' });
    const Newer = R.Manager.DownloadScripts('127.0.0.1', R.Port, [Missing]);
    await assert.rejects(Newer, /gone\.sh/);
    await assert.rejects(Older, /gone\.sh/, 'the older one is not reported as done');
    assert.deepEqual(Ended, []);
    assert.deepEqual(R.Asked, ['A/a.sh', 'B/run.sh', 'B/gone.sh']);
    // One that failed does not hold up the next.
    await R.Manager.DownloadScripts('127.0.0.1', R.Port, [R.Entry('B', ['run.sh'])]);
    assert.deepEqual(fs.readdirSync(R.Scripts), ['B']);
  } finally {
    R.close();
  }
});

test('an answer that is not a catalog neither stops a deploy under way nor removes anything', async () => {
  const R = await rig({ 'A/a.sh': 'a', 'A/b.sh': 'b' }, { 'A/a.sh': 200 });
  try {
    const Deploy = R.Manager.DownloadScripts('127.0.0.1', R.Port, [R.Entry('A', ['a.sh', 'b.sh'])]);
    await pause(80);
    await R.Manager.DownloadScripts('127.0.0.1', R.Port, null);
    await Deploy;
    assert.deepEqual(fs.readdirSync(path.join(R.Scripts, 'A')).sort(), ['a.sh', 'b.sh']);
  } finally {
    R.close();
  }
});

test('a file an interrupted deploy had put there goes once the server drops it', async () => {
  const R = await rig({ 'A/a.sh': 'a', 'A/b.sh': 'b', 'A/c.sh': 'c' }, { 'A/b.sh': 200 });
  try {
    const Older = R.Manager.DownloadScripts('127.0.0.1', R.Port, [
      R.Entry('A', ['a.sh', 'b.sh', 'c.sh']),
    ]);
    await pause(100);
    await R.Manager.DownloadScripts('127.0.0.1', R.Port, [R.Entry('A', ['c.sh'])]);
    await Older;
    assert.deepEqual(fs.readdirSync(path.join(R.Scripts, 'A')), ['c.sh']);
  } finally {
    R.close();
  }
});

test('a deploy over a plain connection stops once a catalog came over an encrypted one', async () => {
  const R = await rig({ 'A/a.sh': 'a', 'A/b.sh': 'b', 'B/a.sh': 'b' }, { 'A/a.sh': 200 });
  try {
    const First = R.Manager.DownloadScripts('127.0.0.1', R.Port, [R.Entry('A', ['a.sh', 'b.sh'])]);
    await pause(80);
    await R.Manager.SetScripts([R.Entry('A', ['a.sh'])], { Trusted: true });
    await assert.rejects(First, /encrypted/);
    assert.deepEqual(R.Asked, ['A/a.sh']);
    // On a client that goes on without encryption, plain deploys work as ever.
    await R.Manager.DownloadScripts('127.0.0.1', R.Port, [R.Entry('B', ['a.sh'])]);
    assert.deepEqual(fs.readdirSync(R.Scripts), ['B']);
  } finally {
    R.close();
  }
});

test('a download that has died does not hold up the next deploy; one that is only slow is finished', async () => {
  let Died = false;
  const R = await rig(
    { 'A/dead.bin': 'x'.repeat(1000), 'A/run.sh': 'a', 'B/slow.bin': 'y'.repeat(9) },
    {},
    {
      // The cable is pulled after the first byte: nothing more, and no end either.
      'A/dead.bin': (Res) => {
        if (Died) return Res.end('x'.repeat(1000));
        Died = true;
        Res.writeHead(200, { 'content-length': 1000 });
        Res.write('x');
      },
    }
  );
  const S = await rig(
    { 'B/slow.bin': 'y'.repeat(9) },
    {},
    {
      'B/slow.bin': async (Res) => {
        for (let I = 0; I < 9; I += 1) {
          Res.write('y');
          await pause(500);
        }
        Res.end();
      },
    }
  );
  try {
    const Dead = R.Entry('A', ['dead.bin', 'run.sh']);
    const Slow = S.Entry('B', ['slow.bin']);
    const First = [R.deploy(Dead), S.deploy(Slow)];
    await pause(200);
    const Began = Date.now();
    await Promise.all([R.deploy(Dead), S.deploy(Slow), ...First]);
    assert.ok(Date.now() - Began < 15_000, `waited ${Date.now() - Began} ms`);
    assert.deepEqual(R.Asked, ['A/dead.bin', 'A/dead.bin', 'A/run.sh']);
    assert.deepEqual(S.Asked, ['B/slow.bin'], 'a slow download is not started over');
  } finally {
    R.close();
    S.close();
  }
});
