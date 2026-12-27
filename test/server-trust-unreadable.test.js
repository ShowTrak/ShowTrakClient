// A pin that is on disk and cannot be read just now.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const { createSelfSigned } = require('./helpers/self-signed');
const D = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p, 'index.js');
const SERVER = createSelfSigned();
const loggerStub = { CreateLogger: () => createSilentLogger() };
function trust(t, Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-enc-'))) {
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const M = loadWithMocks(D('ServerTrust'), {
    '../Logger': loggerStub,
    '../AppData': { Manager: { GetProfileDirectory: () => Dir, Initialize: () => {} } },
  });
  return { M, Trust: M.Manager, Dir };
}

test('a pin that is there but cannot be read just now is not taken for no pin', (t) => {
  const H = trust(t);
  H.Trust.Pin({ Certificate: SERVER.Certificate });
  H.Trust.ResetCacheForTests();
  const File = path.join(H.Dir, 'ServerTrust.json');
  const Real = fs.readFileSync;
  const Mock = t.mock.method(fs, 'readFileSync', function (Target, ...Rest) {
    if (Target !== File) return Real.call(fs, Target, ...Rest);
    throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
  });
  try {
    H.Trust.Get();
  } catch {
    /* saying so is fine */
  }
  Mock.mock.restore();
  assert.notEqual(H.Trust.Get(), null, 'the pin is used again once it can be read');
});
