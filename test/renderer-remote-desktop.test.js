const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers the plain parts of Remote Desktop's pages: what the Access tab shows
// (lib/remote-desktop-model.ts), when the capture page compresses a picture
// (lib/remote-desktop-pacer.ts), when it looks at the screen less often
// (lib/remote-desktop-rest.ts), which pictures it compares
// (lib/remote-desktop-compare.ts), and when it compresses them as a film
// (lib/remote-desktop-content.ts).

const LIB = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app', 'lib');
const { GetRemoteDesktopModel } = require(path.join(LIB, 'remote-desktop-model.js'));
const { Pacer, SamePixels, SETTLE_AT_MS } = require(path.join(LIB, 'remote-desktop-pacer.js'));
const { Comparing, FILM_AFTER, LOOK_EVERY } = require(path.join(LIB, 'remote-desktop-compare.js'));
const { Rest, STILL_MS } = require(path.join(LIB, 'remote-desktop-rest.js'));
const { Content, ...Film } = require(path.join(LIB, 'remote-desktop-content.js'));

// ---- The Access tab ---------------------------------------------------------------

const status = (Overrides) => ({
  Mode: 'control',
  Detail: 'As it is',
  Supported: true,
  Missing: { control: [], view: [] },
  MacVersion: null,
  Resume: null,
  Service: null,
  ...Overrides,
});

test('the choice and its line are what the main process says', () => {
  const Model = GetRemoteDesktopModel(status({ Mode: 'view' }));
  assert.deepEqual(Model, {
    mode: 'view',
    hint: 'As it is',
    supported: true,
    needsAttention: false,
    service: null,
  });
  assert.equal(GetRemoteDesktopModel(null).hint, 'Checking...');
});

test('macOS: a permission taken away needs attention, for the choice that takes it', () => {
  const attention = (Overrides) => GetRemoteDesktopModel(status(Overrides)).needsAttention;
  const Missing = { control: ['accessibility'], view: [] };
  assert.equal(attention({ Missing }), true);
  assert.equal(attention({ Mode: 'view', Missing }), false);
  assert.equal(attention({ Mode: 'off', Missing }), false);
  const Service = { control: ['service'], view: ['service'] };
  assert.equal(attention({ Missing: Service }), false, 'the service has a row of its own');
});

test('where it cannot work it shows as off, whatever was chosen before', () => {
  const Model = GetRemoteDesktopModel(status({ Supported: false }));
  assert.deepEqual([Model.mode, Model.supported], ['off', false]);
});

test('Windows: the service can be installed, updated and removed', () => {
  const model = (State, Busy = false) => {
    const { service } = GetRemoteDesktopModel(status({ Service: { State, Busy } }));
    return [service.badge.label, service.install, service.showRemove, service.busy];
  };
  assert.deepEqual(model('not-installed'), ['Not installed', 'Install Service', false, false]);
  assert.deepEqual(model('installed'), ['Installed', null, true, false]);
  assert.deepEqual(model('update-needed', true), ['Update needed', 'Update Service', true, true]);
});

// ---- The pacer ----------------------------------------------------------------------

/** A pacer with a clock and a compressor whose frames are `Bytes` large. */
function run({ Max = 3, Fps = 20, Bitrate = 3_000_000, Bytes = 1000 } = {}) {
  const Pace = new Pacer();
  Pace.Configure(Max, Fps, Bitrate);
  const H = { Pace, now: 0, sent: [], Bytes, acknowledge: true };
  H.pump = () => {
    const Next = Pace.Next(H.now);
    if (!Next) return false;
    Pace.NoteSubmitted(H.now);
    const Seq = Pace.NoteOutput(H.now, H.Bytes, H.now);
    H.sent.push({ At: H.now, Key: Next.Key, Seq });
    Pace.NoteProgress(H.acknowledge ? Seq : 0, Seq, H.now);
    return true;
  };
  /** Let time pass, with a change every `Every` milliseconds. */
  H.pass = (Ms, Every = Infinity) => {
    for (const End = H.now + Ms; H.now < End; H.now += 1) {
      if (H.now % Every === 0) Pace.NoteChange(H.now);
      H.pump();
    }
  };
  return H;
}

test('the first picture can be decoded on its own, and the ones after it build on it', () => {
  const H = run();
  H.pass(200, 50);
  assert.deepEqual(
    H.sent.map((Frame) => Frame.Key),
    [true, false, false, false]
  );
  H.Pace.WantKey();
  H.pump();
  assert.equal(H.sent.at(-1).Key, true);
});

test('a picture that stops changing is sent a few times more, and then nothing is', () => {
  const H = run();
  H.pass(1);
  H.sent.length = 0;
  H.now = 1000;
  H.Pace.NoteChange(1000);
  H.pass(5000);
  assert.deepEqual(
    H.sent.map((Frame) => Frame.At - 1000),
    [0, ...SETTLE_AT_MS.map((After) => After + 50)]
  );
  assert.equal(H.Pace.WaitMs(H.now), null, 'no timer is left running');
});

test('between regular changes at a low rate nothing is sent twice', () => {
  const H = run({ Fps: 4 });
  H.pass(4000, 250);
  assert.equal(H.sent.length, 16);
});

test('held to a lower rate it sends the newest picture in turn, and at once when that ends', () => {
  const H = run();
  H.pass(1000, 50);
  H.sent.length = 0;
  const From = H.now;
  H.Pace.Limit(0.5, H.now);
  H.pass(10_000, 50);
  assert.ok(H.sent.length >= 4 && H.sent.length <= 6, `${H.sent.length} in ten seconds`);
  assert.ok(H.sent.slice(1).every((Frame, Index) => Frame.At - H.sent[Index].At >= 2000));
  assert.ok(H.sent[0].At - From <= 2000);
  // Waiting for its turn is not being behind: the server would lower the quality.
  assert.equal(H.Pace.NoteChange(H.now), false);
  const Wait = H.Pace.WaitMs(H.now);
  assert.ok(Wait > 1 && Wait <= 2000, `asks to be woken in ${Wait} ms`);
  const Before = H.sent.length;
  H.Pace.Limit(null, H.now);
  H.pump();
  assert.equal(H.sent.length, Before + 1);
});

test('at a lower rate a picture that stopped changing is still sent once more', () => {
  const H = run();
  H.pass(3000);
  H.Pace.Limit(0.5, H.now);
  H.sent.length = 0;
  H.Pace.NoteChange(H.now);
  H.pass(10_000);
  assert.equal(H.sent.length, 2);
  assert.equal(H.Pace.WaitMs(H.now), null, 'no timer is left running');
  // Looked at again: it is made crisp.
  H.Pace.Limit(null, H.now);
  H.pass(5000);
  assert.equal(H.sent.length, 2 + SETTLE_AT_MS.length);
});

test('a window that does not keep up gets fewer pictures, never late ones', () => {
  const H = run({ Max: 3 });
  H.acknowledge = false;
  H.pass(1000, 50);
  assert.equal(H.sent.length, 3);
  assert.equal(H.Pace.WaitMs(H.now), null, 'waits for word from the server');
  assert.equal(H.Pace.NoteChange(H.now), true, 'the change before this one was never sent');
  H.Pace.NoteProgress(3, 3, H.now);
  H.pump();
  assert.deepEqual([H.sent.length, H.sent[3].Key], [4, false], 'nothing has to be repaired');
});

test('nothing is compressed while more than one frame has not left this machine', () => {
  const Pace = new Pacer();
  Pace.Configure(8, 20, 3_000_000);
  const send = (Now) => {
    Pace.NoteChange(Now);
    if (!Pace.Next(Now)) return false;
    Pace.NoteSubmitted(Now);
    Pace.NoteOutput(Now, 1000, Now);
    return true;
  };
  assert.deepEqual([send(0), send(50), send(100)], [true, true, false]);
  Pace.NoteProgress(0, 1, 100);
  assert.equal(send(150), true);
});

test('the bandwidth is a ceiling, whatever the compressor makes of the picture', () => {
  const H = run({ Bytes: 300_000 });
  H.pass(20_000, 50);
  const Megabits = (H.sent.length * 300_000 * 8) / 20 / 1e6;
  assert.ok(Megabits > 2.5 && Megabits < 3.4, `${Megabits} Mbit/s`);
  const Small = run({ Bytes: 15_000 });
  Small.pass(20_000, 50);
  assert.equal(Small.sent.length, 400, 'one that keeps to it is not held back');
});

test('frames the encoder leaves out are not waited for, and the picture is still sent', () => {
  const Pace = new Pacer();
  Pace.Configure(8, 20, 3_000_000);
  const submit = (Now, Change = true) => {
    if (Change) Pace.NoteChange(Now);
    const Next = Pace.Next(Now);
    if (Next) Pace.NoteSubmitted(Now, Next.Key);
    return Next;
  };
  assert.deepEqual(submit(1), { Key: true });
  assert.ok(submit(51));
  assert.equal(submit(101), null, 'two are in the encoder');
  assert.equal(Pace.WaitMs(101), null, 'and nothing else will bring this up again');
  assert.equal(Pace.NoteLeftOut(51), 2);
  assert.deepEqual(submit(151, false), { Key: true }, 'decoding still has to start somewhere');
  Pace.NoteOutput(151, 1000, 160);
  Pace.NoteProgress(1, 1, 160);
  // The last change of all is left out: it is sent although nothing changes after it.
  assert.deepEqual(submit(201), { Key: false });
  assert.equal(Pace.NoteLeftOut(201), 1);
  assert.deepEqual(submit(251, false), { Key: false });
  // One that comes out says that those before it do not, and is the newer picture.
  assert.ok(submit(301));
  Pace.NoteOutput(301, 1000, 310);
  Pace.NoteProgress(2, 2, 310);
  assert.equal(Pace.NoteLeftOut(301), 0);
  assert.equal(submit(311, false), null);
});

test('one new picture of the whole screen does not hold up the ones after it', () => {
  const H = run();
  H.pass(2000, 50);
  H.sent.length = 0;
  H.Bytes = 250_000;
  H.pass(50, 50);
  H.Bytes = 1000;
  H.pass(500, 50);
  assert.equal(H.sent.length, 11);
});

/** A link of so many kbit/s, and so many milliseconds there and back. */
function overLink({ Kbps, RoundTripMs, Bytes, Fps = 30, Seconds = 20 }) {
  const Pace = new Pacer();
  Pace.Configure(Math.max(3, Math.ceil(Fps * 0.4)), Fps, 8_000_000);
  const Coming = [];
  const Late = [];
  let Free = 0;
  let Sent = 0;
  for (let Now = 0; Now < Seconds * 1000; Now += 1) {
    while (Coming.length && Coming[0].At <= Now) {
      const { Seq, Taken } = Coming.shift();
      Late.push(Now - Taken);
      Pace.NoteProgress(Seq, Seq, Now);
    }
    if (Now % Math.round(1000 / Fps) === 0) Pace.NoteChange(Now);
    if (!Pace.Next(Now)) continue;
    Pace.NoteSubmitted(Now);
    const Seq = Pace.NoteOutput(Now, Bytes, Now);
    Pace.NoteProgress(0, Seq, Now);
    Sent += 1;
    Free = Math.max(Free, Now) + (Bytes * 8) / Kbps;
    Coming.push({ At: Free + RoundTripMs, Seq, Taken: Now });
  }
  return { PerSecond: Sent / Seconds, WorstMs: Math.max(...Late) };
}

test('on a slow link a picture is never far behind, however large they are', () => {
  // A frame of 100 KB takes 0.8 s over this one. A dozen of them would be ten.
  const Video = overLink({ Kbps: 1000, RoundTripMs: 160, Bytes: 100_000 });
  assert.ok(Video.WorstMs < 1100, `${Video.WorstMs} ms`);
  const Smaller = overLink({ Kbps: 1000, RoundTripMs: 160, Bytes: 12_000 });
  assert.ok(Smaller.WorstMs < 1000, `${Smaller.WorstMs} ms`);
  assert.ok(Smaller.PerSecond > 9, `the link is used: ${Smaller.PerSecond} a second`);
});

test('a link with room is not held back, near or far', () => {
  const Near = overLink({ Kbps: 1_000_000, RoundTripMs: 2, Bytes: 30_000 });
  assert.ok(Near.PerSecond > 29, `${Near.PerSecond} a second`);
  const Far = overLink({ Kbps: 50_000, RoundTripMs: 200, Bytes: 30_000 });
  assert.ok(Far.PerSecond > 28, `${Far.PerSecond} a second`);
});

test('pictures are the same only when every byte is', () => {
  const Picture = Uint8Array.from({ length: 1027 }, (_, Index) => Index);
  assert.equal(SamePixels(Picture, Picture.slice()), true);
  for (const At of [0, 512, 1023, 1024, 1026]) {
    const Other = Picture.slice();
    Other[At] ^= 1;
    assert.equal(SamePixels(Picture, Other), false, `byte ${At}`);
  }
  assert.equal(SamePixels(Picture, Picture.slice(1)), false);
});

// ---- A still screen -------------------------------------------------------------------

/** A Rest that has been told of a change at `At`, and has come to rest after it. */
function resting(Resting = new Rest(), At = 0) {
  Resting.NoteChange(At);
  assert.equal(Resting.NoteSame(At + STILL_MS - 1), null, 'not still for long enough');
  assert.equal(Resting.NoteSame(At + STILL_MS), 'watch');
  assert.equal(Resting.NoteSame(At + STILL_MS + 50), null, 'nothing is watching yet');
  assert.equal(Resting.NoteWatching(), 'rest');
  assert.equal(Resting.NoteSame(At + STILL_MS + 60), null, 'the look at once');
  assert.equal(Resting.NoteSame(At + STILL_MS + 1060), null);
  return Resting;
}

test('a still screen is looked at less often until something is said to change on it', () => {
  const Resting = resting();
  assert.equal(Resting.NoteAnnounced(9000), 'wake');
  assert.equal(Resting.NoteAnnounced(9001), null, 'once');
  assert.equal(Resting.NoteChange(9020), null, 'the picture of it');
  resting(Resting, 9100);
});

test('it does not rest when something changes while that is being arranged', () => {
  const Resting = new Rest();
  Resting.NoteChange(0);
  Resting.NoteSame(STILL_MS);
  Resting.NoteChange(STILL_MS + 10);
  assert.equal(Resting.NoteWatching(), null);
  assert.equal(Resting.NoteSame(2 * STILL_MS + 10), 'watch', 'it is asked again');
  assert.equal(Resting.NoteAnnounced(3 * STILL_MS), null, 'announced before it rested');
  assert.equal(Resting.NoteWatching(), null);
});

test('changes that nobody announced are seen, and end the resting when there are more', () => {
  const Resting = new Rest();
  for (let Time = 0; Time < 30_000; Time += 10_000) {
    resting(Resting, Time);
    assert.equal(Resting.NoteChange(Time + 5000), 'wake');
  }
  Resting.NoteChange(40_000);
  assert.equal(Resting.NoteSame(60_000), null, 'not relied on any more');
});

test('what happened just before anybody was watching is seen by the look at once', () => {
  const Resting = new Rest();
  for (let Time = 0; Time < 100_000; Time += 10_000) {
    Resting.NoteChange(Time);
    assert.equal(Resting.NoteSame(Time + STILL_MS), 'watch', 'and is not held against it');
    assert.equal(Resting.NoteWatching(), 'rest');
    assert.equal(Resting.NoteChange(Time + STILL_MS + 20), 'wake');
  }
});

test('other settings start at the full rate', () => {
  const Resting = resting();
  Resting.Reset(5000);
  assert.equal(Resting.NoteSame(5010), null);
  assert.equal(Resting.NoteChange(5100), null, 'the rate has been set already');
});

// ---- Comparing pictures ---------------------------------------------------------------

/** What is done with each of these pictures, `true` for one like the one before it. */
function looks(Compared, Pictures) {
  return Pictures.map((Same) => {
    const Look = Compared.Next();
    if (Look === 'compare') Compared.Note(Same);
    return Look;
  });
}

test('while everything moves only one picture in a while is compared, with the one before it', () => {
  const Compared = new Comparing();
  const Film = looks(Compared, Array(FILM_AFTER + 2 * LOOK_EVERY).fill(false));
  assert.ok(Film.slice(0, FILM_AFTER).every((Look) => Look === 'compare'));
  const Rounds = Film.slice(FILM_AFTER);
  assert.equal(Rounds.filter((Look) => Look === 'compare').length, 2);
  Film.forEach((Look, Index) => {
    if (Look === 'compare') assert.notEqual(Film[Index - 1], 'skip', 'that one was not kept');
  });
});

test('once it stops, that is noticed within one round, and each picture is compared again', () => {
  const Compared = new Comparing();
  looks(Compared, Array(FILM_AFTER).fill(false));
  const Still = looks(Compared, Array(LOOK_EVERY + 20).fill(true));
  assert.equal(Still.indexOf('compare'), LOOK_EVERY - 1);
  assert.ok(Still.slice(LOOK_EVERY - 1).every((Look) => Look === 'compare'));
});

test('typing and a slow animation are compared all the time', () => {
  const Compared = new Comparing();
  const Pictures = Array.from({ length: 200 }, (_, Index) => Index % 5 === 0);
  assert.ok(looks(Compared, Pictures).every((Look) => Look === 'compare'));
});

// ---- Text or a film ---------------------------------------------------------------

/** One at 3 Mbit/s and 20 pictures a second: 18 750 bytes for each. */
const shown = (Bitrate = 3_000_000) => {
  const Of = new Content();
  Of.Configure(Bitrate, 20);
  return Of;
};
/** How many pictures of this size it takes for a film, up to a minute of them. */
const picturesUntilFilm = (Of, Bytes) => {
  for (let Count = 1; Count <= 1200; Count += 1)
    if (Of.NoteOutput(Bytes(Count), false)) return Count;
  return null;
};

test('a film is one when picture after picture needs all there is for it', () => {
  const Of = shown();
  assert.equal(Of.Hint, 'text');
  assert.equal(
    picturesUntilFilm(Of, () => 18_000),
    Film.FILM_AFTER
  );
  assert.equal(Of.Hint, 'motion');
  assert.equal(Of.NoteOutput(18_000, false), false, 'said once');
});

test('a film with a picture now and then that repeats is still one', () => {
  const Took = picturesUntilFilm(shown(), (Count) => (Count % 5 ? 18_000 : 200));
  assert.ok(Took && Took < 20 * 5, String(Took));
});

test('a page that scrolls is not, nor is a whole new picture now and then', () => {
  assert.equal(
    picturesUntilFilm(shown(), () => 9_000),
    null
  );
  assert.equal(
    picturesUntilFilm(shown(), (Count) => (Count % 10 ? 500 : 60_000)),
    null
  );
  const Of = shown();
  for (let Count = 0; Count < 100; Count += 1) assert.equal(Of.NoteOutput(60_000, true), false);
});

test('once the screen is still it is text again', () => {
  const Of = shown();
  picturesUntilFilm(Of, () => 18_000);
  assert.equal(Of.NoteSame(1000), false);
  Of.NoteChange();
  assert.equal(Of.NoteSame(1900), false);
  assert.equal(Of.NoteSame(1900 + Film.STILL_MS - 1), false, 'it moved since');
  assert.equal(Of.NoteSame(1900 + Film.STILL_MS), true);
  assert.equal(Of.Hint, 'text');
  assert.equal(Of.NoteSame(9000), false, 'said once');
});

test('on a slow link it stays text, also when a film was playing before', () => {
  const Of = shown(Film.FILM_FROM_BPS - 1);
  assert.equal(
    picturesUntilFilm(Of, () => 1_000_000),
    null
  );
  const Before = shown();
  picturesUntilFilm(Before, () => 18_000);
  Before.Configure(8_000_000, 30);
  assert.equal(Before.Hint, 'motion', 'a better preset changes nothing about what is shown');
  Before.Configure(800_000, 10);
  assert.equal(Before.Hint, 'text');
});
