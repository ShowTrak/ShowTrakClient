const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

// The resident helper behind the macOS samplers (src/Modules/CommandHost): one
// lsappinfo, one osascript, each fed a command per line. Its framing, queueing
// and failure handling are pinned here against a scripted child; the real tools
// are exercised at the bottom, on a Mac only.

const HOST_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'CommandHost', 'index.js');
const loggerStub = { CreateLogger: () => createSilentLogger() };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function createChild() {
  const child = new EventEmitter();
  child.writes = [];
  child.killed = false;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.resume = () => {};
  child.stdin = new EventEmitter();
  child.stdin.write = (chunk) => {
    child.writes.push(String(chunk));
    return true;
  };
  child.kill = () => {
    child.killed = true;
  };
  /** The token the last request asked to see, as lsappinfo's framing writes it. */
  child.lastToken = () => {
    const last = child.writes[child.writes.length - 1] || '';
    return /ShowTrak\d+End/.exec(last)[0];
  };
  /** Answer the last request the way `lsappinfo file /dev/stdin` does. */
  child.answer = (body) => {
    child.stdout.emit('data', `${body}Unrecognized command: ${child.lastToken()}\n`);
  };
  return child;
}

function loadHost({ spawnThrows = false, priorities } = {}) {
  const spawned = [];
  const mod = loadWithMocks(HOST_PATH, {
    child_process: {
      spawn: (command, args) => {
        if (spawnThrows) throw new Error('spawn EPERM');
        const child = createChild();
        child.command = command;
        child.args = args;
        child.pid = 2000 + spawned.length;
        spawned.push(child);
        return child;
      },
    },
    '../Logger': loggerStub,
    '../Utils/process-priority': {
      LowerChildPriority: (child) => priorities && priorities.push(child.pid),
    },
  });
  const create = (options = {}) =>
    mod.CreateCommandHost('Test', {
      Command: 'lsappinfo',
      Args: ['file', '/dev/stdin'],
      Frame: (command, token) => `${command}\n${token}\n`,
      IdleMs: 0,
      StartupAllowanceMs: 0,
      ...options,
    });
  return { create, spawned };
}

test('one helper serves every request, and an answer is what came before its token', async () => {
  const priorities = [];
  const { create, spawned } = loadHost({ priorities });
  const host = create();

  const first = host.Run('front', 1000);
  assert.equal(spawned.length, 1, 'the helper starts on first use');
  assert.deepEqual(spawned[0].args, ['file', '/dev/stdin']);
  assert.match(spawned[0].writes[0], /^front\nShowTrak\d+End\n$/);
  spawned[0].answer('ASN:0x0-0x1234:\n');
  assert.deepEqual(await first, [null, 'ASN:0x0-0x1234:\n']);

  const second = host.Run('visibleProcessList', 1000);
  assert.equal(spawned.length, 1, 'a second request must not start another process');
  spawned[0].answer('ASN:0x0-0x1-"Finder": \n');
  assert.deepEqual(await second, [null, 'ASN:0x0-0x1-"Finder": \n']);
  assert.deepEqual(priorities, [2000], 'the helper runs below normal priority');
  assert.equal(host.IsRunning(), true);
  host.Dispose();
});

test('requests are sent one at a time, in order', async () => {
  const { create, spawned } = loadHost();
  const host = create();
  const a = host.Run('visibleProcessList', 1000);
  const b = host.Run('front', 1000);
  assert.equal(spawned[0].writes.length, 1, 'the second waits for the first answer');
  spawned[0].answer('list\n');
  assert.deepEqual(await a, [null, 'list\n']);
  assert.equal(spawned[0].writes.length, 2);
  assert.match(spawned[0].writes[1], /^front\n/);
  spawned[0].answer('front\n');
  assert.deepEqual(await b, [null, 'front\n']);
  host.Dispose();
});

test('an answer split across chunks, token included, still completes once', async () => {
  const { create, spawned } = loadHost();
  const host = create();
  const pending = host.Run('front', 1000);
  const token = spawned[0].lastToken();
  spawned[0].stdout.emit('data', 'ASN:0x0-');
  spawned[0].stdout.emit('data', '0x99:\nUnrecognized command: ');
  spawned[0].stdout.emit('data', token.slice(0, 5));
  spawned[0].stdout.emit('data', `${token.slice(5)}\n`);
  assert.deepEqual(await pending, [null, 'ASN:0x0-0x99:\n']);
  host.Dispose();
});

test('an empty answer is an answer', async () => {
  const { create, spawned } = loadHost();
  const host = create();
  const pending = host.Run('info -only LSDisplayName ASN:0x0-0x5', 1000);
  spawned[0].answer('');
  assert.deepEqual(await pending, [null, '']);
  host.Dispose();
});

test('a warm helper that misses a deadline is replaced, not given up on', async () => {
  const { create, spawned } = loadHost();
  const host = create();
  const warm = host.Run('front', 1000);
  spawned[0].answer('ASN:0x0-0x1:\n');
  await warm;

  const [error, out] = await host.Run('front', 5);
  assert.match(String(error && error.message), /timed out/);
  assert.equal(out, null);
  assert.equal(spawned[0].killed, true, 'the wedged helper is killed');
  assert.equal(host.IsUnavailable(), false);

  const next = host.Run('front', 1000);
  assert.equal(spawned.length, 2, 'the next request starts a fresh helper');
  spawned[1].answer('ASN:0x0-0x2:\n');
  assert.deepEqual(await next, [null, 'ASN:0x0-0x2:\n']);
  host.Dispose();
});

test('a helper that never answers its first request is given up on for the session', async () => {
  const { create, spawned } = loadHost();
  const host = create();
  const [error] = await host.Run('front', 5);
  assert.match(String(error && error.message), /timed out/);
  assert.equal(host.IsUnavailable(), true);
  assert.equal(host.IsRunning(), false);

  const [again] = await host.Run('front', 1000);
  assert.match(String(again && again.message), /unavailable/);
  assert.equal(spawned.length, 1, 'no further helper is started');

  host._reset();
  assert.equal(host.IsUnavailable(), false);
});

test('a helper that cannot be started is given up on without throwing', async () => {
  const { create } = loadHost({ spawnThrows: true });
  const host = create();
  const [error, out] = await host.Run('front', 1000);
  assert.match(String(error && error.message), /unavailable/);
  assert.equal(out, null);
  assert.equal(host.IsUnavailable(), true);
});

test('an error before the first answer (no such tool) is given up on too', async () => {
  const { create, spawned } = loadHost();
  const host = create();
  const pending = host.Run('front', 1000);
  spawned[0].emit('error', Object.assign(new Error('spawn lsappinfo ENOENT'), { code: 'ENOENT' }));
  const [error] = await pending;
  assert.match(String(error && error.message), /ENOENT/);
  assert.equal(host.IsUnavailable(), true);
});

test('a warm helper that exits fails the request in flight and is restarted on demand', async () => {
  const { create, spawned } = loadHost();
  const host = create();
  const warm = host.Run('front', 1000);
  spawned[0].answer('x\n');
  await warm;

  const inFlight = host.Run('front', 1000);
  const queued = host.Run('visibleProcessList', 1000);
  spawned[0].emit('exit', 1, null);
  const [error] = await inFlight;
  assert.match(String(error && error.message), /exited/);
  assert.equal(host.IsUnavailable(), false, 'one crash is not a reason to give up');

  await tick();
  assert.equal(spawned.length, 2, 'the queued request gets a fresh helper');
  assert.match(spawned[1].writes[0], /^visibleProcessList\n/);
  spawned[1].answer('list\n');
  assert.deepEqual(await queued, [null, 'list\n']);
  host.Dispose();
});

test('Dispose stops the helper and fails whatever was waiting', async () => {
  const { create, spawned } = loadHost();
  const host = create();
  const active = host.Run('front', 1000);
  const queued = host.Run('front', 1000);
  host.Dispose();
  assert.equal(spawned[0].killed, true);
  assert.match(String((await active)[0].message), /disposed/);
  assert.match(String((await queued)[0].message), /disposed/);
  assert.equal(host.IsRunning(), false);
  assert.equal(host.IsUnavailable(), false, 'a disposed helper may start again');
});

test('a helper that cannot be killed does not take the client down', async () => {
  const { create, spawned } = loadHost();
  const host = create();
  const first = host.Run('front', 1000);
  // What Node does when the signal cannot be delivered (EPERM).
  spawned[0].kill = () => spawned[0].emit('error', new Error('kill EPERM'));
  spawned[0].answer('x\n');
  await first;
  assert.doesNotThrow(() => host.Dispose());
  assert.equal(host.IsRunning(), false);
});

test('an idle helper stops itself, and the next request starts another', async () => {
  const { create, spawned } = loadHost();
  const host = create({ IdleMs: 10 });
  const first = host.Run('front', 1000);
  spawned[0].answer('x\n');
  await first;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(spawned[0].killed, true);
  assert.equal(host.IsRunning(), false);

  const next = host.Run('front', 1000);
  assert.equal(spawned.length, 2);
  spawned[1].answer('y\n');
  assert.deepEqual(await next, [null, 'y\n']);
  host.Dispose();
});

test('output nobody asked for is dropped rather than completing a later request', async () => {
  const { create, spawned } = loadHost();
  const host = create();
  const first = host.Run('front', 1000);
  spawned[0].answer('one\n');
  await first;
  spawned[0].stdout.emit('data', 'noise\n');
  const second = host.Run('front', 1000);
  spawned[0].answer('two\n');
  assert.deepEqual(await second, [null, 'two\n']);
  host.Dispose();
});

// The real tools, on a Mac: the framing above is only worth anything if
// lsappinfo and the JXA level reader really answer this way.
const onMac = { skip: process.platform !== 'darwin' && 'needs macOS' };

test(
  'real lsappinfo answers through the helper exactly as a one-shot run does',
  onMac,
  async () => {
    const { execFileSync } = require('node:child_process');
    const real = loadWithMocks(HOST_PATH, { '../Logger': loggerStub });
    const host = real.CreateCommandHost('lsappinfo', {
      Command: 'lsappinfo',
      Args: ['file', '/dev/stdin'],
      Frame: (command, token) => `${command}\n${token}\n`,
      IdleMs: 0,
    });
    try {
      const [error, front] = await host.Run('front', 5000);
      assert.equal(error, null);
      assert.match(front, /^ASN:0x[0-9a-f]+-0x[0-9a-f]+:\n$/i);
      const [, name] = await host.Run('info -only LSDisplayName ASN:0x0-0x1', 5000);
      assert.equal(
        name,
        execFileSync('lsappinfo', ['info', '-only', 'LSDisplayName', 'ASN:0x0-0x1']).toString()
      );
    } finally {
      host.Dispose();
    }
  }
);

test('the real JXA level reader prints what `get volume settings` prints', onMac, async () => {
  const { execFileSync } = require('node:child_process');
  const macos = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'AudioMonitor', 'macos.js'),
    { '../Logger': loggerStub }
  );
  const reader = macos._internal.VolumeReader;
  try {
    const [error, text] = await reader.Run('volume', 10000);
    assert.equal(error, null);
    const oneShot = execFileSync('osascript', ['-e', 'get volume settings']).toString();
    assert.equal(text, oneShot);
    const [, unknown] = await reader.Run('bogus', 5000);
    assert.equal(unknown, 'ERROR unknown command\n');
  } finally {
    reader.Dispose();
  }
});
