// A listed folder that a script run as administrator made again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const Runtime = require('@showtrak/protocol/runtime');
const S = require('./helpers/script-elevation-harness');

test(
  'a LISTED folder a root script recreated can never be deployed over',
  {
    skip:
      process.platform === 'win32'
        ? 'the helper is only asked to remove things on macOS and Linux'
        : process.getuid?.() === 0,
  },
  async (t) => {
    const Lib = 'echo lib\n';
    const Sum = (X) => Runtime.ChecksumBuffer(Buffer.from(X));
    const H = await S.setup({
      script: {
        Elevated: true,
        Files: [
          { Path: S.FILE, Type: 'file', Checksum: Sum(S.BODY) },
          { Path: 'lib', Type: 'directory' },
          { Path: 'lib/common.sh', Type: 'file', Checksum: Sum(Lib) },
        ],
      },
    });
    const Srv = http.createServer((q, r) => r.end(q.url.endsWith('common.sh') ? Lib : S.BODY));
    await new Promise((R) => Srv.listen(0, '127.0.0.1', R));
    const Dir = path.join(H.scriptFolder, 'lib');
    fs.mkdirSync(Dir);
    fs.writeFileSync(path.join(Dir, 'common.sh'), 'rewritten by the script\n');
    // Neither the folder nor the file is writable by this account, as when they are root's.
    fs.chmodSync(path.join(Dir, 'common.sh'), 0o444);
    fs.chmodSync(Dir, 0o555);
    t.after(() => {
      fs.chmodSync(Dir, 0o755);
      Srv.close();
      Srv.closeAllConnections();
    });
    // The helper, answering as root would: it can remove what this account cannot.
    const Answer = setInterval(() => {
      const Child = H.state.children.find((C) => !C.answered);
      if (!Child) return;
      Child.answered = true;
      const Target = H.state.spawned.at(-1).Args.at(-1);
      fs.chmodSync(Target, 0o755);
      fs.rmSync(Target, { recursive: true });
      Child.emit('close', 0);
    }, 2);
    t.after(() => clearInterval(Answer));
    let Err = null;
    await H.Manager.DownloadScripts('127.0.0.1', Srv.address().port, [H.entry]).catch(
      (E) => (Err = E)
    );
    assert.equal(Err, null, 'the deploy goes through');
    assert.equal(fs.readFileSync(path.join(Dir, 'common.sh'), 'utf8'), Lib);
    assert.deepEqual(
      H.state.spawned.map((S) => S.Args.at(-1)),
      [fs.realpathSync(Dir)],
      'only that folder is removed'
    );
  }
);
