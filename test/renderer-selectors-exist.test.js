// Every element ID the renderer paints must exist in the HTML it paints into.
//
// The renderer is deliberately untested against a DOM (no jsdom), so a selector
// that matches nothing fails silently: jQuery returns an empty set and every
// .text()/.addClass() call on it is a no-op. The panel simply stays blank, which
// on a client PC reads as "the client is not working" with no error anywhere.
//
// This became a live risk when the profile panel moved from being assembled with
// .html() to being painted by ID against static markup - the IDs are now a
// contract between two files that nothing else checks.
//
// Static analysis, so it holds without a browser: extract $('#ID') selectors from
// the renderer sources and assert each ID appears as an id="..." in the matching
// HTML entry point.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const UI_DIR = path.join(__dirname, '..', 'src', 'UI');

/** Renderer entry point -> the HTML document it is loaded into. */
const ENTRY_POINTS = [
  { script: path.join(UI_DIR, 'js', 'app', 'main.ts'), html: path.join(UI_DIR, 'index.html') },
  {
    script: path.join(UI_DIR, 'js', 'app', 'network-tab.ts'),
    html: path.join(UI_DIR, 'index.html'),
  },
  {
    script: path.join(UI_DIR, 'js', 'app', 'identify-overlay.ts'),
    html: path.join(UI_DIR, 'identify-overlay.html'),
  },
  {
    script: path.join(UI_DIR, 'js', 'app', 'launch-countdown.ts'),
    html: path.join(UI_DIR, 'launch-countdown-overlay.html'),
  },
];

/**
 * IDs referenced as byId('FOO') (lib/dom.ts), $('#FOO'), or getElementById('FOO'),
 * and any 'FOO_BAR' string: several are painted from a list.
 */
function extractReferencedIds(source) {
  const ids = new Set();
  const jqueryIdSelector = /\$\(\s*(['"`])#([A-Za-z0-9_-]+)\1\s*\)/g;
  const getElementById = /getElementById\(\s*(['"`])([A-Za-z0-9_-]+)\1\s*\)/g;
  const byId = /\bbyId(?:<[^>]+>)?\(\s*(['"`])([A-Za-z0-9_-]+)\1\s*\)/g;
  const listed = /(['"`])([A-Z]+(?:_[A-Z]+)+)\1/g;
  for (const re of [jqueryIdSelector, getElementById, byId, listed]) {
    let match;
    while ((match = re.exec(source)) !== null) ids.add(match[2]);
  }
  return ids;
}

function extractDeclaredIds(html) {
  const ids = new Set();
  const re = /\sid=(['"])([A-Za-z0-9_-]+)\1/g;
  let match;
  while ((match = re.exec(html)) !== null) ids.add(match[2]);
  return ids;
}

for (const { script, html } of ENTRY_POINTS) {
  const scriptName = path.basename(script);
  const htmlName = path.basename(html);

  test(`${scriptName} only targets IDs that exist in ${htmlName}`, () => {
    const referenced = extractReferencedIds(fs.readFileSync(script, 'utf8'));
    const declared = extractDeclaredIds(fs.readFileSync(html, 'utf8'));

    assert.ok(referenced.size > 0, `expected ${scriptName} to reference at least one element ID`);

    const missing = [...referenced].filter((id) => !declared.has(id)).sort();
    assert.deepEqual(
      missing,
      [],
      `${scriptName} paints IDs that ${htmlName} does not declare: ${missing.join(', ')}`
    );
  });
}

// --- The config window's tabs -------------------------------------------------

const INDEX_HTML = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8');

/** Every start tag carrying `attribute="value"`. */
function tagsWith(attribute, value) {
  return [...INDEX_HTML.matchAll(/<[a-z][^>]*>/g)]
    .map(([tag]) => tag)
    .filter((tag) => tag.includes(`${attribute}="${value}"`));
}

const attribute = (tag, name) => (new RegExp(`\\s${name}="([^"]*)"`).exec(tag) || [])[1];

test('every tab has its panel, and exactly the selected one starts shown', () => {
  const tabs = tagsWith('role', 'tab');
  const panels = tagsWith('role', 'tabpanel');
  assert.ok(tabs.length > 1);
  assert.equal(panels.length, tabs.length);
  for (const tab of tabs) {
    const panel = panels.find((one) => attribute(one, 'id') === attribute(tab, 'aria-controls'));
    assert.ok(panel, `${attribute(tab, 'id')} has no panel`);
    assert.equal(attribute(panel, 'aria-labelledby'), attribute(tab, 'id'));
    const selected = attribute(tab, 'aria-selected') === 'true';
    assert.equal(/\shidden(\s|>)/.test(panel), !selected, attribute(tab, 'id'));
  }
  assert.equal(tabs.filter((tab) => attribute(tab, 'aria-selected') === 'true').length, 1);
});

test('every tab the main process can open exists', () => {
  // An unknown name is ignored by the page, so a renamed tab would silently
  // open the window on Connection instead.
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'main', 'app-window.ts'),
    'utf8'
  );
  const [, names] = /type ConfigTab = ([^;]+);/.exec(source);
  const tabs = [...names.matchAll(/'([a-z]+)'/g)].map((match) => match[1]);
  assert.ok(tabs.length > 0);
  const declared = extractDeclaredIds(INDEX_HTML);
  for (const name of tabs) assert.ok(declared.has(`TAB_${name.toUpperCase()}`), name);
});

test('every tone a status can have has a colour', () => {
  const models = fs.readFileSync(path.join(UI_DIR, 'js', 'app', 'lib', 'status-models.ts'), 'utf8');
  const css = fs.readFileSync(path.join(UI_DIR, 'index.css'), 'utf8');
  const [, names] = /export type Tone = ([^;]+);/.exec(models);
  // Muted is what a dot looks like with no tone of its own.
  const tones = [...names.matchAll(/'([a-z]+)'/g)].map((match) => match[1]);
  assert.ok(tones.includes('muted'));
  for (const tone of tones.filter((name) => name !== 'muted')) {
    assert.ok(css.includes(`[data-tone='${tone}']`), tone);
  }
});

// --- Never markup from data ---------------------------------------------------

test('the renderer never assembles markup, and the page would refuse injected script', () => {
  // The client ID and the endpoint come from a server payload, and building
  // markup out of them made this an injection sink in a context-isolated window.
  for (const file of ['main.ts', 'network-tab.ts', 'lib/dom.ts', 'lib/tabs.ts']) {
    const source = fs.readFileSync(path.join(UI_DIR, 'js', 'app', file), 'utf8');
    assert.equal(
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\.html\(/.test(source),
      false,
      file
    );
  }
  assert.match(INDEX_HTML, /default-src 'none'; style-src 'self'; script-src 'self'/);
  // The policy blocks these, so one written here would silently do nothing.
  assert.equal(/\sstyle="|\son[a-z]+="|<style|<script(?![^>]*\ssrc=)/.test(INDEX_HTML), false);
});
