const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// Covers src/Modules/RemoteDesktop/host/watcher.ts: the program that says when a
// still screen changes is started when that is first asked, and a session goes on
// as usual without it.

const { CreateWatcher } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'RemoteDesktop', 'host', 'watcher.js')
);

const BOUNDS = { x: 1920, y: 0, width: 1920, height: 1080 };

function setup(Program = '/program') {
  const H = { children: [], told: [], log: [] };
  H.Watcher = CreateWatcher({
    Bounds: BOUNDS,
    FindProgram: () => Program,
    Spawn: (File, Args) => {
      const Child = Object.assign(new EventEmitter(), {
        Args,
        lines: [],
        ended: false,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      Child.stdin = {
        destroyed: false,
        write: (Text) => Child.lines.push(JSON.parse(Text)),
        end: () => (Child.ended = true),
        on: () => {},
      };
      H.children.push(Child);
      return Child;
    },
    Tell: (What) => H.told.push(What),
    Log: (Message) => H.log.push(Message),
  });
  return H;
}

test('one program is asked each time, about this monitor, and what it says is passed on', () => {
  const H = setup();
  assert.equal(H.children.length, 0, 'none before the screen is still');
  H.Watcher.Watch();
  const [Child] = H.children;
  assert.deepEqual(Child.Args, ['watch']);
  Child.stdout.emit('data', Buffer.from('{"t":"watching"}\n{"t":"other"}\n{"t":"chan'));
  Child.stdout.emit('data', Buffer.from('ged"}\n'));
  assert.deepEqual(H.told, ['watching', 'changed']);
  H.Watcher.Watch();
  assert.equal(H.children.length, 1);
  assert.deepEqual(Child.lines, [
    { t: 'watch', bounds: BOUNDS },
    { t: 'watch', bounds: BOUNDS },
  ]);
  H.Watcher.End();
  assert.equal(Child.ended, true);
  Child.emit('close', 0);
  assert.deepEqual(H.log, [], 'that was meant to happen');
});

test('without the program nothing is ever said, so the capture never rests', () => {
  const H = setup(null);
  H.Watcher.Watch();
  H.Watcher.Watch();
  assert.deepEqual([H.children.length, H.told, H.log], [0, [], []]);
});

test('when it stops, a resting capture is woken, and it is not started again', () => {
  const H = setup();
  H.Watcher.Watch();
  H.children[0].stderr.emit('data', Buffer.from('this X server has no DAMAGE extension\n'));
  H.children[0].emit('close', 1);
  assert.deepEqual(H.told, ['changed']);
  assert.match(H.log[0], /no DAMAGE extension/);
  H.Watcher.Watch();
  assert.equal(H.children.length, 1);
});
