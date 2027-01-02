const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// Covers src/Modules/RemoteDesktop/still-program.ts: the native program that takes
// the small pictures is started for the first one, is gone a while after the last,
// and whenever it cannot take one the answer is null, for the other way to do it.

const { CreateStillProgram } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'RemoteDesktop', 'still-program.js')
);

const ASK = {
  Bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  Width: 832,
  Height: 468,
  Quality: 60,
  Since: null,
};

function setup(t, { Program = '/program' } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const H = { children: [], log: [] };
  H.Stills = CreateStillProgram({
    FindProgram: () => Program,
    Spawn: (File, Args) => {
      const Child = Object.assign(new EventEmitter(), {
        Args,
        lines: [],
        ended: false,
        killed: false,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: () => (Child.killed = true),
        say: (Message) => Child.stdout.emit('data', Buffer.from(`${JSON.stringify(Message)}\n`)),
        /** Answer what was asked last. */
        answer: (Message) => Child.say({ t: 'picture', id: Child.lines.at(-1).id, ...Message }),
      });
      Child.stdin = {
        write: (Text) => Child.lines.push(JSON.parse(Text)),
        end: () => (Child.ended = true),
        on: () => {},
      };
      H.children.push(Child);
      return Child;
    },
    Log: (Message) => H.log.push(Message),
  });
  return H;
}

const PICTURE = {
  tag: 'n1',
  width: 832,
  height: 468,
  jpeg: Buffer.from('jpeg').toString('base64'),
};

test('one program is kept, and told which picture is already there', async (t) => {
  const H = setup(t);
  assert.equal(H.children.length, 0, 'none before the first picture');
  const First = H.Stills.Take(ASK);
  const [Child] = H.children;
  assert.deepEqual(Child.Args, ['stills']);
  Child.say({ t: 'picture', id: 99, tag: 'another', width: 1, height: 1 });
  Child.answer(PICTURE);
  assert.deepEqual(await First, {
    Hash: 'n1',
    Image: Buffer.from('jpeg'),
    Width: 832,
    Height: 468,
  });
  const Second = H.Stills.Take({ ...ASK, Since: 'n1' });
  assert.deepEqual(Child.lines[1], {
    t: 'still',
    id: 2,
    bounds: ASK.Bounds,
    width: 832,
    height: 468,
    quality: 60,
    since: 'n1',
  });
  Child.answer({ ...PICTURE, jpeg: undefined });
  assert.equal((await Second).Image, null);
  assert.equal(H.children.length, 1);
  assert.deepEqual(H.log, []);
});

test('it is gone when nobody has asked for a while, and comes back', async (t) => {
  const H = setup(t);
  for (let Round = 0; Round < 3; Round++) {
    const Taken = H.Stills.Take(ASK);
    H.children[0].answer(PICTURE);
    await Taken;
    // The longest a server waits between two.
    t.mock.timers.tick(30_000);
    assert.equal(H.children[0].ended, false);
  }
  t.mock.timers.tick(60_000);
  assert.equal(H.children[0].ended, true);
  H.children[0].emit('close', 0);
  assert.deepEqual(H.log, [], 'that was meant to happen');
  const Taken = H.Stills.Take(ASK);
  H.children[1].answer(PICTURE);
  assert.equal((await Taken).Hash, 'n1');
});

test('a picture it cannot take goes the other way, for a while, and is logged once', async (t) => {
  const H = setup(t);
  for (let Round = 0; Round < 2; Round++) {
    const Taken = H.Stills.Take(ASK);
    H.children[0].answer({ t: 'failed', error: 'Windows does not show the desktop now' });
    assert.equal(await Taken, null);
    assert.equal(await H.Stills.Take(ASK), null, 'not asked again at once');
    assert.equal(H.children[0].lines.length, Round + 1);
    t.mock.timers.tick(10_000);
  }
  assert.equal(H.log.length, 1);
  assert.match(H.log[0], /does not show the desktop now/);
  const Back = H.Stills.Take(ASK);
  H.children[0].answer(PICTURE);
  assert.equal((await Back).Hash, 'n1');
});

test('one that ends or says nothing is replaced, and nobody is left waiting', async (t) => {
  const H = setup(t);
  const Lost = H.Stills.Take(ASK);
  H.children[0].stderr.emit('data', Buffer.from('this X server has no DAMAGE extension\n'));
  H.children[0].emit('close', 1);
  assert.equal(await Lost, null);
  assert.match(H.log[0], /no DAMAGE extension/);
  t.mock.timers.tick(10_000);
  const Silent = H.Stills.Take(ASK);
  t.mock.timers.tick(5_000);
  assert.equal(await Silent, null);
  assert.equal(H.children[1].killed, true);
  t.mock.timers.tick(10_000);
  const Again = H.Stills.Take(ASK);
  // The old one only notices now: that is not about the new one.
  H.children[1].emit('close', null);
  H.children[2].answer(PICTURE);
  assert.equal((await Again).Hash, 'n1');
});

test('ended from here, whoever waits is answered and nothing is logged', async (t) => {
  const H = setup(t);
  const Waiting = H.Stills.Take(ASK);
  H.Stills.End();
  assert.equal(await Waiting, null);
  assert.equal(H.children[0].ended, true);
  H.children[0].emit('close', 0);
  assert.deepEqual(H.log, []);
  H.Stills.End();
});

test('without the program nothing is started', async (t) => {
  const H = setup(t, { Program: null });
  assert.equal(await H.Stills.Take(ASK), null);
  assert.deepEqual([H.children.length, H.log], [0, []]);
});
