// A deploy fetches every file it is told of, whatever it is called.
const test = require('node:test');
const assert = require('node:assert/strict');
const Runtime = require('@showtrak/protocol/runtime');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const MODULE_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js');
async function rig(Files, Delay = {}) {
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
    const Body = Files[Name];
    setTimeout(() => {
      Res.statusCode = Body === undefined ? 404 : 200;
      Res.end(Body);
    }, Delay[Name] || 0);
  });
  await new Promise((R) => Server.listen(0, '127.0.0.1', R));
  const { Manager } = loadWithMocks(MODULE_PATH, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../AppData': {
      Manager: { GetScriptsDirectory: () => Scripts, GetProfileDirectory: () => Dir },
    },
    '../Broadcast': { Manager: { emit() {}, on() {} } },
  });
  const Entry = (ID, Names) => ({
    ID,
    Name: ID,
    isEnabled: true,
    isValid: true,
    Timeout: 5000,
    Platforms: { Linux: 'run.sh', macOS: 'run.sh', Windows: 'run.sh' },
    Arguments: {},
    Files: Names.map((P) => ({
      Path: P,
      Type: 'file',
      Checksum: Runtime.ChecksumBuffer(Buffer.from(Files[`${ID}/${P}`])),
    })),
  });
  return {
    Manager,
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
