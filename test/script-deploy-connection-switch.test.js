// A download that outlasts the switch to an encrypted connection.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const Runtime = require('@showtrak/protocol/runtime');
const S = require('./helpers/script-elevation-harness');

test('a download begun on a plain connection writes nothing once the catalog is trusted', async (t) => {
  const Bad = S.scriptPrinting('unverified');
  const H = await S.setup({ script: { Elevated: true }, trusted: false });
  let Let;
  const Held = new Promise((R) => (Let = R));
  const Srv = http.createServer(async (_q, r) => {
    await Held;
    r.end(Bad);
  });
  await new Promise((R) => Srv.listen(0, '127.0.0.1', R));
  t.after(() => {
    Srv.close();
    Srv.closeAllConnections();
  });
  const Files = [
    { Path: S.FILE, Type: 'file', Checksum: Runtime.ChecksumBuffer(Buffer.from(Bad)) },
  ];
  const Old = H.Manager.DownloadScripts('127.0.0.1', Srv.address().port, [
    { ...H.entry, Files },
  ]).catch((E) => E.message);
  await S.settle();
  await H.Manager.SetScripts([H.entry], { Trusted: true });
  H.state.autoSpawn = false; // the helper is still being started
  const Run = H.Manager.Execute('r', 'script-1', undefined, null, null, S.SERVER_ELEVATED);
  while (!H.state.spawned.length) await new Promise((R) => setTimeout(R, 5));
  Let();
  const Said = await Old;
  const OnDisk = fs.readFileSync(H.scriptFile, 'utf8');
  H.state.children[0].exitCode = 0;
  H.state.children[0].emit('close', 0, null);
  await Run;
  assert.equal(OnDisk, S.BODY, 'what the helper is about to start is what was checked');
  assert.match(String(Said), /unencrypted connection/);
});
