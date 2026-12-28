// Which server, and which of its addresses, a search settles on
// (src/main/discovery.ts), when more than one is on offer.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

const flush = () => new Promise((resolve) => setImmediate(resolve));

const Announced = (identity, addresses, from) => ({
  name: identity,
  port: 3000,
  txt: { ServerIdentity: identity },
  addresses,
  ...(from ? { referer: { address: from } } : {}),
});

/**
 * discoverSingleServer, over a browse whose answers the test gives. `answering`
 * are the addresses where a ShowTrak Server answers; `other` where something else does.
 */
function load(t, { answering = [], other = [], own = '10.0.40.7/24' } = {}) {
  let found, accept;
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { hostname } = new URL(url);
    asked.push(hostname);
    if (answering.includes(hostname)) {
      return { text: async () => '{"code":0,"message":"Transport unknown"}' };
    }
    if (other.includes(hostname)) return { text: async () => '<html>router</html>' };
    throw new Error('ECONNREFUSED');
  });
  const { discoverSingleServer } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'main', 'discovery.js'),
    {
      '../Modules/Logger': { CreateLogger: () => createSilentLogger() },
      '../Modules/Bonjour': {
        Manager: {
          Stop: async () => {},
          OnFind: (callback, filter) => {
            found = callback;
            accept = filter;
          },
        },
      },
      'node:os': {
        networkInterfaces: () => ({
          eth0: [{ family: 'IPv4', address: own.split('/')[0], cidr: own }],
        }),
      },
    }
  );
  return {
    discoverSingleServer,
    asked,
    // As the Bonjour module does it: the first one that is accepted ends the browse.
    answer: (Server) => {
      if (accept(Server)) found(Server);
    },
  };
}

test('a server with several cards is tried where its answer came from, then in our subnet, then the rest', async (t) => {
  const Addresses = ['192.168.1.50', '10.0.40.20', '172.16.0.5'];
  const Cases = [
    // [answering, expected, addresses asked]
    [['192.168.1.50', '10.0.40.21'], '10.0.40.21', ['10.0.40.21']],
    [['192.168.1.50', '10.0.40.20'], '10.0.40.20', ['10.0.40.21', '10.0.40.20']],
    [['172.16.0.5'], '172.16.0.5', ['10.0.40.21', '10.0.40.20', '192.168.1.50', '172.16.0.5']],
    // Nothing answers (yet): the best guess, which is searched for again if it is wrong.
    [[], '10.0.40.21', ['10.0.40.21', '10.0.40.20', '192.168.1.50', '172.16.0.5']],
  ];
  for (const [answering, Expected, Asked] of Cases) {
    const H = load(t, { answering });
    const Search = H.discoverSingleServer(12000);
    H.answer(Announced('a', Addresses, '10.0.40.21'));
    assert.deepEqual(await Search, { IP: Expected, Port: 3000, ServerIdentity: 'a' });
    assert.deepEqual(H.asked, Asked);
    t.mock.restoreAll();
  }
});

test('a router that passes the answer on is not taken for the server', async (t) => {
  const H = load(t, { answering: ['10.9.0.4'], other: ['10.0.40.1'] });
  const Search = H.discoverSingleServer(12000);
  H.answer(Announced('a', ['10.9.0.4'], '10.0.40.1'));
  assert.equal((await Search).IP, '10.9.0.4');
});

test('the server a client last belonged to is taken although another answers first', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const H = load(t);
  const Search = H.discoverSingleServer(12000, { PreferredServerIdentity: 'a' });
  H.answer(Announced('b', ['10.0.40.21']));
  t.mock.timers.tick(500);
  H.answer(Announced('a', ['10.0.40.20']));
  assert.equal((await Search).ServerIdentity, 'a');
});

test('without that server the first other one is taken after two seconds, or at the end of the search', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const AnsweredAt of [0, 11500]) {
    const H = load(t);
    let Result;
    void H.discoverSingleServer(12000, { PreferredServerIdentity: 'a' }).then((R) => (Result = R));
    t.mock.timers.tick(AnsweredAt);
    H.answer(Announced('b', ['10.0.40.21']));
    H.answer(Announced('c', ['10.0.40.22']));
    t.mock.timers.tick(499);
    await flush();
    assert.equal(Result, undefined);
    t.mock.timers.tick(AnsweredAt ? 1 : 1501);
    await flush();
    assert.equal(Result.ServerIdentity, 'b');
  }
});

test('an answer without an address does not end the search, but the time does', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const AnsweredAt of [0, 11500]) {
    const H = load(t);
    let Result;
    void H.discoverSingleServer(12000, { PreferredServerIdentity: 'a' }).then((R) => (Result = R));
    t.mock.timers.tick(AnsweredAt);
    H.answer(Announced('b', []));
    t.mock.timers.tick(499);
    await flush();
    assert.equal(Result, undefined);
    t.mock.timers.tick(12000);
    await flush();
    assert.equal(Result, null);
  }
});

test('a client that never belonged to a server takes the first answer at once', async (t) => {
  const H = load(t);
  const Search = H.discoverSingleServer(12000, { PreferredServerIdentity: undefined });
  H.answer(Announced('b', ['10.0.40.21']));
  assert.equal((await Search).ServerIdentity, 'b');
});
