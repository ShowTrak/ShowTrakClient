const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { on, once } = require('node:events');

// What ShowTrak Client counts as its own traffic (src/Modules/NetworkUsage),
// against real connections: the counts are Node's, and which connections are
// counted is the point.

const { Manager } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'NetworkUsage', 'index.js')
);
Manager.Start();

/** What `Work` moved, as the module sees it. */
async function moved(Work) {
  const Before = Manager.Read();
  await Work();
  const After = Manager.Read();
  return { Received: After.Received - Before.Received, Sent: After.Sent - Before.Sent };
}

async function listen(t, Server, ...Where) {
  Server.listen(...Where);
  await once(Server, 'listening');
  t.after(() => Server.close());
  return Server.address();
}

/** Answers 3000 bytes to the first 1000 it is sent, and leaves the connection open. */
function answering() {
  return net.createServer((Connection) => {
    let Got = 0;
    Connection.on('error', () => {});
    Connection.on('data', (Data) => {
      Got += Data.length;
      if (Got === 1000) Connection.write(Buffer.alloc(3000));
    });
  });
}

async function exchange(Connection) {
  let Got = 0;
  Connection.write(Buffer.alloc(1000));
  for await (const [Data] of on(Connection, 'data')) {
    Got += Data.length;
    if (Got === 3000) return;
  }
}

test('an open connection is counted, and still is once it has closed', async (t) => {
  const { port } = await listen(t, answering(), 0, '127.0.0.1');
  const Connection = net.connect(port, '127.0.0.1');
  const Whole = await moved(async () => {
    const While = await moved(() => exchange(Connection));
    assert.deepEqual(While, { Received: 3000, Sent: 1000 });
    Connection.destroy();
    await once(Connection, 'close');
  });
  assert.deepEqual(Whole, { Received: 3000, Sent: 1000 });
});

test('fetch and http are counted, whoever opened the connection', async (t) => {
  const Server = http.createServer((_Request, Response) => Response.end(Buffer.alloc(20_000)));
  const { port } = await listen(t, Server, 0, '127.0.0.1');
  t.after(() => Server.closeAllConnections());
  const Fetched = await moved(async () => (await fetch(`http://127.0.0.1:${port}`)).arrayBuffer());
  assert.ok(Fetched.Received > 20_000 && Fetched.Received < 21_000, String(Fetched.Received));
  assert.ok(Fetched.Sent > 0);
  const Got = await moved(async () => {
    const [Response] = await once(http.get({ port, host: '127.0.0.1', agent: false }), 'response');
    Response.resume();
    await once(Response, 'end');
  });
  assert.ok(Got.Received > 20_000 && Got.Received < 21_000, String(Got.Received));
});

test('a pipe on this machine is not network traffic', async (t) => {
  const Folder = fs.mkdtempSync(path.join(os.tmpdir(), 'st-usage-'));
  t.after(() => fs.rmSync(Folder, { recursive: true, force: true }));
  const Pipe =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\showtrak-usage-${process.pid}`
      : path.join(Folder, 'p.sock');
  await listen(t, answering(), Pipe);
  const Connection = net.connect(Pipe);
  t.after(() => Connection.destroy());
  assert.deepEqual(await moved(() => exchange(Connection)), { Received: 0, Sent: 0 });
});

test('a connection cut off with data still queued: the total neither drops nor sticks', async (t) => {
  const Server = net.createServer((Connection) => {
    Connection.on('error', () => {});
    Connection.pause();
  });
  const { port } = await listen(t, Server, 0, '127.0.0.1');
  const Connection = net.connect(port, '127.0.0.1');
  Connection.on('error', () => {});
  await once(Connection, 'connect');
  Connection.write(Buffer.alloc(50_000_000));
  Connection.write(Buffer.alloc(1000));
  const Before = Manager.Read().Sent;
  Connection.destroy();
  await once(Connection, 'close');
  assert.equal(Manager.Read().Sent, Before);
  // And the next connection counts from the first byte.
  const Other = await listen(t, answering(), 0, '127.0.0.1');
  const Next = net.connect(Other.port, '127.0.0.1');
  t.after(() => Next.destroy());
  assert.deepEqual(await moved(() => exchange(Next)), { Received: 3000, Sent: 1000 });
});

test('an app update downloaded by Chromium is added, and nonsense is not', async () => {
  assert.deepEqual(await moved(() => Manager.AddReceived(4096)), { Received: 4096, Sent: 0 });
  for (const Bad of [0, -5, Number.NaN, Infinity]) {
    assert.deepEqual(await moved(() => Manager.AddReceived(Bad)), { Received: 0, Sent: 0 });
  }
});

test('starting twice does not count anything twice', async (t) => {
  Manager.Start();
  const { port } = await listen(t, answering(), 0, '127.0.0.1');
  const Connection = net.connect(port, '127.0.0.1');
  t.after(() => Connection.destroy());
  assert.deepEqual(await moved(() => exchange(Connection)), { Received: 3000, Sent: 1000 });
});
