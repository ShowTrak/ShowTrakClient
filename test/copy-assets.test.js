// scripts/copy-assets.js: what `npm run build` puts in dist/ besides the compiled
// code. `npm test` builds first, so this reads the files that would ship.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

test('the window ships with squircle corners, and its source says plain border-radius', () => {
  assert.doesNotMatch(read('src', 'UI', 'index.css'), /corner-shape: squircle|--squircle-scale/);

  const shipped = read('dist', 'UI', 'index.css');
  assert.match(shipped, /corner-shape:squircle/);
  assert.match(shipped, /@supports \(corner-shape:squircle\)\{:root\{--squircle-scale:/);
});

test('files that are not stylesheets are copied as they are', () => {
  for (const file of ['index.html', 'identify-overlay.html', 'launch-countdown-overlay.html']) {
    assert.equal(read('dist', 'UI', file), read('src', 'UI', file), file);
  }
});
