// The real Bonjour module under the real discoverSingleServer, over a stand-in
// bonjour-service that behaves as the library does (a stopped or listener-less
// browser reports nothing).
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const D = (...p) => path.join(__dirname, '..', 'dist', ...p);
const Logger = { CreateLogger: () => createSilentLogger() };
test.beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval'] }));
test.afterEach(() => mock.timers.reset());
const svc = (identity, ip) => ({
  name: identity,
  fqdn: identity,
  host: 'h',
  port: 3000,
  type: 'showtrak',
  txt: { ServerIdentity: identity },
  addresses: [ip],
});

test("the client's own server is found although another server answers first", async () => {
  const browsers = [];
  function Bonjour() {
    return {
      destroy() {},
      find() {
        const B = new EventEmitter();
        B.services = [];
        B.start = () => {};
        B.update = () => {};
        B.stop = () => {
          B.stopped = true;
        };
        browsers.push(B);
        return B;
      },
    };
  }
  const BonjourModule = loadWithMocks(D('Modules', 'Bonjour', 'index.js'), {
    'bonjour-service': Bonjour,
    '../Logger': Logger,
    os: { networkInterfaces: () => ({}) },
  });
  const { discoverSingleServer } = loadWithMocks(D('main', 'discovery.js'), {
    '../Modules/Logger': Logger,
    '../Modules/Bonjour': BonjourModule,
  });
  const Found = discoverSingleServer(12000, { ExpectedServerIdentity: 'ours' });
  const announce = (S) => {
    for (const B of [...browsers]) if (!B.stopped) B.emit('up', S);
  };
  announce(svc('theirs', '10.0.0.50'));
  announce(svc('ours', '10.0.0.99'));
  for (let i = 0; i < 14; i++) {
    mock.timers.tick(1000);
    await new Promise((r) => setImmediate(r));
  }
  const Result = await Found;
  assert.equal(Result && Result.IP, '10.0.0.99');
});
