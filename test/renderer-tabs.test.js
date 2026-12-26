const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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

test("every tab names its heading in the user guide, for the footer's ? button", () => {
  const Html = fs.readFileSync(path.join(__dirname, '..', 'src', 'UI', 'index.html'), 'utf8');
  const Tabs = Html.match(/<button[^>]*role="tab"[^>]*>/g) ?? [];
  assert.equal(Tabs.length, 5);
  for (const Tab of Tabs) assert.match(Tab, /data-help="[a-z]+(-[a-z]+)*"/, Tab);
  assert.match(Html, /id="HELP_LINK"[^>]*href="https:\/\/showtrak\.co\.uk\/docs\/client"/);
});
