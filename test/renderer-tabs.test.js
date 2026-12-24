const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// The keys that move between the config window's tabs (src/UI/js/app/lib/tabs.ts).

const { NextTabIndex } = require(
  path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app', 'lib', 'tabs.js')
);

test('the arrow keys move one tab along and wrap at the ends', () => {
  assert.equal(NextTabIndex('ArrowRight', 0, 4), 1);
  assert.equal(NextTabIndex('ArrowRight', 3, 4), 0);
  assert.equal(NextTabIndex('ArrowLeft', 2, 4), 1);
  assert.equal(NextTabIndex('ArrowLeft', 0, 4), 3);
});

test('Home and End go to the first and last tab', () => {
  assert.equal(NextTabIndex('Home', 2, 4), 0);
  assert.equal(NextTabIndex('End', 1, 4), 3);
});

test('any other key is left to the window', () => {
  for (const Key of ['Tab', 'Enter', ' ', 'ArrowDown', 'a']) {
    assert.equal(NextTabIndex(Key, 1, 4), null, Key);
  }
});
