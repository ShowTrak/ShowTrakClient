// The limit on reported sensors must not hide the hottest one.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SanitizeSensors,
  ParseNvidiaSmi,
  MAX_REPORTED_SENSORS,
} = require('../dist/Modules/TemperatureMonitor/sensors.js');

test('a hot GPU after more than 32 other sensors is still reported', () => {
  const board = Array.from({ length: 40 }, (_, i) => ({
    Name: `coretemp Core ${i}`,
    Kind: 'cpu',
    Celsius: 45,
  }));
  const gpu = ParseNvidiaSmi('0, NVIDIA GeForce RTX 3080, 96'); // appended last, as WithNvidia does
  const out = SanitizeSensors([...board, ...gpu]);
  assert.equal(
    Math.max(...out.map((s) => s.Celsius)),
    96,
    'the hottest sensor is what the server judges'
  );
  assert.equal(out.length, MAX_REPORTED_SENSORS);
});

test('names stay stable whichever sensors make the cut', () => {
  const list = (hot) =>
    Array.from({ length: 40 }, (_, i) => ({
      Name: 'Temperature',
      Kind: 'storage',
      Celsius: i === hot ? 80 : 40,
    }));
  assert.equal(SanitizeSensors(list(37)).find((s) => s.Celsius === 80)?.Name, 'Temperature #38');
});
