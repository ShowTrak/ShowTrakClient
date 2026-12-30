const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const { PS_DIR } = require('./helpers/fake-powershell');

// The native reader (src/Modules/PowerShell/reader.ts) that answers the Windows samplers
// before PowerShell is asked. The rule that matters most: whatever is wrong with it,
// PowerShell answers as it did before there was one.

const { Reader } = loadWithMocks(path.join(PS_DIR, 'reader.js'), {
  '../Logger': { CreateLogger: () => createSilentLogger() },
});

const IN_POWERSHELL = [null, 'PowerShell'];

/** A reader that answers with `Answers(op, fields)`: text, an Error, 'die' or nothing. */
function setup({ Answers, IsThere = () => true, InPowerShell = IN_POWERSHELL }) {
  const State = { Started: 0, Asked: [], PowerShell: 0, Closed: 0 };
  const Start = () => {
    State.Started += 1;
    const Process = new EventEmitter();
    Process.stdout = new EventEmitter();
    Process.EndInput = () => (State.Closed += 1);
    Process.Say = (Text) => {
      const { id, op, ...Fields } = JSON.parse(Text);
      State.Asked.push(op);
      const Said = Answers(op, Fields);
      if (Said === undefined) return;
      setImmediate(() => {
        if (Said === 'die') return Process.emit('close');
        const Failed = Said instanceof Error;
        const Answer = Failed
          ? { error: { code: 'refused', message: Said.message } }
          : { ok: Said };
        Process.stdout.emit('data', Buffer.from(`${JSON.stringify({ id, ...Answer })}\n`));
      });
    };
    return Process;
  };
  const It = new Reader(Start, IsThere);
  const Ask = (Op, TimeoutMs = 1000, Fields) =>
    It.Ask({ Op, Fields }, TimeoutMs, async () => {
      State.PowerShell += 1;
      return InPowerShell;
    });
  return { State, Ask, It };
}

test('it answers, and PowerShell is not started', async () => {
  const { State, Ask } = setup({ Answers: (Op, Fields) => `${Op} ${JSON.stringify(Fields)}` });
  assert.deepEqual(await Ask('services'), [null, 'services {}']);
  assert.deepEqual(await Ask('audio-level', 1000, { volume: 5 }), [
    null,
    'audio-level {"volume":5}',
  ]);
  assert.deepEqual([State.Started, State.PowerShell], [1, 0]);
});

test('a copy without it asks PowerShell', async () => {
  const { State, Ask } = setup({ Answers: () => 'x', IsThere: () => false });
  assert.deepEqual(await Ask('services'), IN_POWERSHELL);
  assert.equal(State.Started, 0);
});

test('one that ends is started again, and left alone when it keeps ending', async () => {
  const { State, Ask } = setup({ Answers: () => 'die' });
  for (let Round = 0; Round < 5; Round += 1) {
    assert.deepEqual(await Ask('services'), IN_POWERSHELL);
    await new Promise((Resolve) => setTimeout(Resolve, 3));
  }
  assert.deepEqual([State.Started, State.PowerShell], [3, 5]);
});

test('one that a virus scanner blocks is left alone as well', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let Starts = 0;
  const It = new Reader(
    () => {
      Starts += 1;
      throw new Error('spawn UNKNOWN');
    },
    () => true
  );
  for (let Round = 0; Round < 5; Round += 1) {
    assert.deepEqual(await It.Ask({ Op: 'usb' }, 1000, async () => IN_POWERSHELL), IN_POWERSHELL);
    t.mock.timers.tick(5);
  }
  assert.equal(Starts, 3);
  t.mock.timers.tick(10 * 60 * 1000);
  await It.Ask({ Op: 'usb' }, 1000, async () => IN_POWERSHELL);
  assert.equal(Starts, 4, 'and tried again later');
});

test('what it cannot answer PowerShell is asked, and goes on being asked if it can', async () => {
  const Answers = (Op) => (Op === 'audio' ? new Error('no') : 'yes');
  const Able = setup({ Answers });
  for (let Round = 0; Round < 3; Round += 1) {
    assert.deepEqual(await Able.Ask('audio'), IN_POWERSHELL);
  }
  assert.deepEqual(Able.State.Asked, ['audio']);
  assert.deepEqual(await Able.Ask('usb'), [null, 'yes'], 'the rest stays with the reader');

  // PowerShell cannot either: no reason to keep one running for it.
  const Unable = setup({ Answers, InPowerShell: [new Error('neither'), null] });
  assert.equal((await Unable.Ask('audio'))[0].message, 'neither');
  for (let Round = 0; Round < 3; Round += 1) {
    assert.equal((await Unable.Ask('audio'))[0].message, 'no');
  }
  assert.equal(Unable.State.PowerShell, 1);
});

test('a slow answer is an error, not a second question to PowerShell', async () => {
  const { State, Ask } = setup({ Answers: (Op) => (Op === 'usb' ? 'yes' : undefined) });
  for (let Round = 0; Round < 4; Round += 1) {
    const [Err, Output] = await Ask('application-open', 5);
    assert.equal(Err.code, 'ETIMEDOUT');
    assert.equal(Output, null);
    // Others are answered, so it is the question that is slow and not the reader.
    assert.deepEqual(await Ask('usb'), [null, 'yes']);
  }
  assert.deepEqual([State.Started, State.PowerShell, State.Closed], [1, 0, 0]);
});

test('one that has gone silent is given up on', async () => {
  const { State, Ask } = setup({ Answers: () => undefined });
  for (let Round = 0; Round < 3; Round += 1) assert.equal((await Ask('usb', 5))[1], null);
  assert.deepEqual(await Ask('usb', 5), IN_POWERSHELL);
  assert.deepEqual([State.Started, State.Closed], [1, 1]);
});
