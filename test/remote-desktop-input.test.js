const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// Covers src/Modules/RemoteDesktop/host/input.ts: that input only ever reaches the
// program that replays it while this client's own preference allows control and
// the server has taken it, and that the program is there for exactly that long.

const { CleanEvent, CreateControl } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'RemoteDesktop', 'host', 'input.js')
);

const BOUNDS = { x: 0, y: 0, width: 1920, height: 1080 };

/** One of every kind of event, as a server in good order would send them. */
const EVENTS = [
  { t: 'm', x: 0.5, y: 0.5 },
  { t: 'b', b: 0, d: true, x: 0.5, y: 0.5 },
  { t: 'w', dx: 0, dy: -1 },
  { t: 'k', c: 'KeyA', d: true },
  { t: 'x', s: 'text' },
];

function setup(Options = {}) {
  const { Allowed = true, Program = '/program' } = Options;
  const Children = [];
  const Told = [];
  const Control = CreateControl({
    Bounds: BOUNDS,
    Allowed,
    FindProgram: () => Program,
    // Asked anew each time: it can be taken away while a session is open.
    MayControl: () => Options.MayControl ?? true,
    Spawn: (File, Args) => {
      const Child = Object.assign(new EventEmitter(), {
        File,
        Args,
        lines: [],
        ended: false,
        killed: [],
        kill: (Signal) => Child.killed.push(Signal),
        stderr: new EventEmitter(),
      });
      Child.stdin = {
        destroyed: false,
        write: (Text) => Child.lines.push(JSON.parse(Text)),
        end: () => (Child.ended = true),
        on: () => {},
      };
      Children.push(Child);
      return Child;
    },
    Tell: (...Args) => Told.push(Args),
    Log: () => {},
  });
  const take = () => {
    Control.Set(true);
    Children.at(-1).emit('spawn');
  };
  return { Control, Children, Told, take };
}

test('view only: nothing is started and every kind of input is dropped, whatever arrives', () => {
  const { Control, Children, Told } = setup({ Allowed: false });
  Control.Input(EVENTS);
  Control.Set(true);
  Control.Input(EVENTS);
  Control.Set(true);
  for (const Event of EVENTS) Control.Input([Event]);
  Control.Input(EVENTS[0]);
  Control.Set(false);
  Control.Input(EVENTS);
  assert.deepEqual(Children, []);
  assert.deepEqual(Told, [
    [false, 'view-only'],
    [false, 'view-only'],
    [false, null],
  ]);
});

test('view only chosen during a session takes control away at once, and it stays away', () => {
  const { Control, Children, Told, take } = setup();
  take();
  Control.Input([EVENTS[3]]);
  Control.Allow(false);
  Control.Input(EVENTS);
  Control.Set(true);
  Control.Input(EVENTS);
  assert.equal(Children.length, 1);
  assert.deepEqual(Children[0].lines, [
    { t: 'init', bounds: BOUNDS },
    { t: 'input', events: [EVENTS[3]] },
    { t: 'release' },
  ]);
  assert.equal(Children[0].ended, true);
  assert.deepEqual(Told, [
    [true, null],
    [false, 'view-only'],
    [false, 'view-only'],
  ]);
  Control.Allow(true);
  assert.equal(Children.length, 1, 'allowed again is not taken again');
});

test('without control taken, input is dropped and no program is started', () => {
  const { Control, Children, Told } = setup();
  Control.Input(EVENTS);
  assert.deepEqual(Children, []);
  assert.deepEqual(Told, []);
});

test('the program is there from taking control to letting go of it', () => {
  const { Control, Children, Told, take } = setup();
  Control.Set(true);
  assert.deepEqual(Told, [], 'said once it runs');
  Children[0].emit('spawn');
  assert.deepEqual([Children[0].File, Children[0].Args], ['/program', ['input']]);
  Control.Set(true);
  Control.Input(EVENTS);
  Control.Set(false);
  Control.Input(EVENTS);
  assert.deepEqual(Children[0].lines, [
    { t: 'init', bounds: BOUNDS },
    { t: 'input', events: EVENTS },
    { t: 'release' },
  ]);
  Children[0].emit('close', 0);
  assert.deepEqual(Told, [
    [true, null],
    [true, null],
    [false, null],
  ]);
  take();
  assert.equal(Children.length, 2);
  Control.End();
  assert.equal(Children[1].ended, true);
});

test('a program that does not end when let go is stopped', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Control, Children, take } = setup();
  take();
  Control.End();
  t.mock.timers.tick(499);
  assert.deepEqual(Children[0].killed, []);
  t.mock.timers.tick(1);
  assert.deepEqual(Children[0].killed, ['SIGKILL']);
});

test('the end is said once every program is gone, one let go of earlier too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Control, Children, take } = setup();
  await Control.End();
  take();
  Control.Set(false);
  take();
  let Over = false;
  const End = Control.End().then(() => (Over = true));
  const Turn = () => new Promise((Resolve) => setImmediate(Resolve));
  Children[1].emit('close', 0);
  await Turn();
  assert.equal(Over, false, 'the first may still be typing');
  t.mock.timers.tick(500);
  await End;
  assert.deepEqual([Children[0].killed, Children[1].killed], [['SIGKILL'], []]);
});

test('losing the program is losing control, and it can be taken again', () => {
  const { Control, Children, Told, take } = setup();
  take();
  Children[0].emit('close', 1);
  Control.Input(EVENTS);
  assert.deepEqual(Told.at(-1), [false, 'unsupported']);
  take();
  assert.deepEqual(Told.at(-1), [true, null]);
  assert.equal(Children.length, 2);
});

test('a program that stops because the permission was taken away says that it was', () => {
  const Options = {};
  const { Children, Told, take } = setup(Options);
  take();
  Options.MayControl = false;
  Children[0].emit('close', 1);
  assert.deepEqual(Told.at(-1), [false, 'permission']);
});

test('control is refused with the reason', () => {
  for (const [Options, Reason] of [
    [{ MayControl: false }, 'permission'],
    [{ Program: null }, 'unsupported'],
  ]) {
    const { Control, Children, Told } = setup(Options);
    Control.Set(true);
    assert.deepEqual(Told, [[false, Reason]]);
    assert.deepEqual(Children, []);
  }
});

test('events are held to what they may be', () => {
  for (const Good of EVENTS) assert.deepEqual(CleanEvent({ ...Good, extra: 1 }), Good);
  assert.deepEqual(CleanEvent({ t: 'm', x: -3, y: 7 }), { t: 'm', x: 0, y: 1 });
  assert.deepEqual(CleanEvent({ t: 'w', dx: 1e9, dy: -1e9 }), { t: 'w', dx: 100, dy: -100 });
  for (const Bad of [
    null,
    'k',
    {},
    { t: 'm', x: 0.5 },
    { t: 'm', x: NaN, y: 0 },
    { t: 'b', b: 9, d: true, x: 0, y: 0 },
    { t: 'k', c: 'Key A; rm', d: true },
    { t: 'k', c: 7, d: true },
    { t: 'x', s: '' },
    { t: 'x', s: 'a'.repeat(64 * 1024 + 1) },
    { t: 'exec', s: 'x' },
  ]) {
    assert.equal(CleanEvent(Bad), null, JSON.stringify(Bad)?.slice(0, 60));
  }
});
