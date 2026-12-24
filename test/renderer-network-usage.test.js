const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// The figures and the graph on the Network tab (src/UI/js/app/lib/network-usage.ts).

const {
  AddReading,
  FormatBytes,
  FormatRate,
  FormatScale,
  GetAverageRate,
  GetGraphPaths,
  GetPosition,
  GetRateAt,
  GetRates,
  GetScaleTop,
} = require(path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app', 'lib', 'network-usage.js'));

/** Readings a second apart, from what was received and sent in each second. */
function readings(...Seconds) {
  const All = [{ At: 1000, Received: 500, Sent: 700 }];
  for (const [Received, Sent] of Seconds) {
    const Last = All.at(-1);
    All.push({
      At: Last.At + 1000,
      Received: Last.Received + Received,
      Sent: Last.Sent + Sent,
    });
  }
  return All;
}

test('rates are what changed between two readings, over the time it really took', () => {
  const [One, Two] = GetRates([
    { At: 1000, Received: 100, Sent: 1000 },
    { At: 2000, Received: 300, Sent: 1000 },
    { At: 6000, Received: 700, Sent: 5000 },
  ]);
  assert.deepEqual(One, { At: 2000, Received: 200, Sent: 0 });
  assert.deepEqual(Two, { At: 6000, Received: 100, Sent: 1000 });
});

test('a minute of readings is kept, and the one its first rate is measured from', () => {
  let Kept = [];
  for (let Second = 0; Second <= 200; Second += 1) {
    Kept = AddReading(Kept, { At: Second * 1000, Received: Second * 10, Sent: 0 });
  }
  assert.equal(GetRates(Kept).length, 60);
  assert.equal(Kept.at(-1).At - Kept[0].At, 60_000);
});

test('after a long gap the graph still reaches back to the edge of its window', () => {
  // A window nobody can see is only read from once a minute.
  const Kept = AddReading(readings([1, 1], [1, 1]), { At: 500_000, Received: 9000, Sent: 9000 });
  assert.deepEqual(
    Kept.map((Reading) => Reading.At),
    [3000, 500_000]
  );
});

test('a reading that is not newer than the last one changes nothing', () => {
  const Before = readings([1, 1]);
  assert.equal(AddReading(Before, { ...Before.at(-1) }), Before);
});

test('an average covers its window, or what there is of it', () => {
  const All = readings([1000, 0], [100, 0], [100, 0], [100, 0], [100, 0], [100, 0]);
  assert.equal(GetAverageRate(All, 'Received', 5000), 100);
  assert.equal(GetAverageRate(All, 'Received', 60_000), 250);
  assert.equal(GetAverageRate(All, 'Sent', 5000), 0);
});

test('timers that run a little early or late do not change what an average covers', () => {
  const At = [0, 1004, 1998, 3003, 4001, 5002, 5996];
  const All = At.map((When, Index) => ({ At: When, Received: Index === 0 ? 0 : 5000, Sent: 0 }));
  // The burst was in the first second, which the last five do not include.
  assert.equal(GetAverageRate(All, 'Received', 5000), 0);
});

test('nothing is claimed before there are two readings', () => {
  assert.equal(GetAverageRate([], 'Sent', 5000), null);
  assert.equal(GetAverageRate(readings(), 'Sent', 5000), null);
  assert.equal(FormatRate(null), '-');
  assert.deepEqual(GetGraphPaths(readings(), 'Sent', 100, 50), { line: '', area: '' });
});

test('rates read in bits and amounts in bytes', () => {
  assert.equal(FormatRate(0), '0 b/s');
  assert.equal(FormatRate(5), '40 b/s');
  assert.equal(FormatRate(325), '2.6 kb/s');
  assert.equal(FormatRate(125_000), '1.0 Mb/s');
  assert.equal(FormatRate(15_625_000), '125 Mb/s');
  assert.equal(FormatBytes(0), '0 B');
  assert.equal(FormatBytes(1536), '1.5 KB');
  assert.equal(FormatBytes(300 * 1024 * 1024), '300 MB');
});

test('a value is never shown as a thousand of the smaller unit', () => {
  assert.equal(FormatRate(124.97), '1.0 kb/s');
  assert.equal(FormatRate(124_990), '1.0 Mb/s');
  assert.equal(FormatBytes(1023.8), '1.0 KB');
});

test('the scale is a round number above the highest rate, of either direction', () => {
  const Top = (...Seconds) => FormatScale(GetScaleTop(GetRates(readings(...Seconds))));
  assert.equal(Top([0, 0]), '10 kb/s');
  assert.equal(Top([10, 309]), '10 kb/s');
  assert.equal(Top([0, 3000]), '50 kb/s');
  assert.equal(Top([11_000, 300]), '100 kb/s');
  assert.equal(Top([12_500, 0]), '100 kb/s');
  assert.equal(Top([12_501, 0]), '200 kb/s');
  assert.equal(Top([14_000_000, 0]), '200 Mb/s');
  assert.equal(FormatScale(GetScaleTop([])), '10 kb/s');
});

test('the graph ends at the last reading and stays inside its height', () => {
  const All = readings([0, 0], [1250, 0], [625, 0]);
  const { line, area } = GetGraphPaths(All, 'Received', 600, 100);
  // 10 kb/s is the top of the scale: 1250 bytes a second.
  assert.equal(line, 'M570.0 100.0 L580.0 100.0 L590.0 0.0 L600.0 50.0');
  assert.equal(area, 'M570.0 100 L570.0 100.0 L580.0 100.0 L590.0 0.0 L600.0 50.0 L600.0 100 Z');
});

test('the pointer picks the nearest second, and never one off the graph', () => {
  const Rates = GetRates(readings([1, 0], [2, 0], [3, 0]));
  assert.equal(GetRateAt(Rates, 1).Received, 3);
  assert.equal(GetRateAt(Rates, GetPosition(3000, 4000) + 0.001).Received, 2);
  assert.equal(GetRateAt(Rates, 0).Received, 1);
  assert.equal(GetRateAt([], 0.5), null);
  const Old = [{ At: 0, Received: 9, Sent: 0 }, ...Rates.map((R) => ({ ...R, At: R.At + 90_000 }))];
  assert.equal(GetRateAt(Old, 0).Received, 1);
});
