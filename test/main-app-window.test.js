const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

// The config window's lifecycle (src/main/app-window.ts): what every window is
// created with, and what closing it does.

const MODULE_PATH = path.join(__dirname, '..', 'dist', 'main', 'app-window.js');

/** Run `fn` with process.platform reading as `platform`. */
function onPlatform(platform, fn) {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...real, value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', real);
  }
}

function load() {
  const windows = [];
  const guarded = [];
  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.visible = false;
      this.destroyed = false;
      this.loads = [];
      this.webContents = new EventEmitter();
      windows.push(this);
    }
    static getFocusedWindow() {
      return windows.find((w) => w.focused) || null;
    }
    loadFile(file, options) {
      this.loads.push([path.basename(file), options && options.hash]);
    }
    isDestroyed() {
      return this.destroyed;
    }
    isFocused() {
      return !!this.focused;
    }
    isMinimized() {
      return false;
    }
    isVisible() {
      return this.visible;
    }
    show() {
      this.visible = true;
    }
    focus() {
      this.focused = true;
    }
    hide() {
      this.visible = false;
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
  }
  const mod = loadWithMocks(MODULE_PATH, {
    electron: { app: { isPackaged: true }, BrowserWindow: FakeBrowserWindow },
    '../Modules/Logger': { CreateLogger: () => createSilentLogger() },
    '@showtrak/protocol/electron-main': {
      applyWindowSecurityGuards: (window) => guarded.push(window),
    },
  });
  return { ...mod, windows, guarded };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function userClose(window) {
  const event = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  window.emit('close', event);
  return event;
}

test('every window is sandboxed, isolated and has no spellchecker', () => {
  const { BASE_WEB_PREFERENCES } = load();
  assert.equal(BASE_WEB_PREFERENCES.sandbox, true);
  assert.equal(BASE_WEB_PREFERENCES.contextIsolation, true);
  assert.equal(BASE_WEB_PREFERENCES.nodeIntegration, false);
  // Hunspell downloads can only fail, slowly, on an air-gapped show network.
  assert.equal(BASE_WEB_PREFERENCES.spellcheck, false);
});

test('the config window gets the shared navigation and link guards', () => {
  // The guards themselves are specified in the protocol repo
  // (spec/electron-main/window.spec.js); what is the Client's is applying them.
  const H = load();
  H.openConfigureWindow();
  assert.deepEqual(H.guarded, H.windows);
  assert.equal(H.windows.length, 1);
});

test('in tray mode a closed config window is destroyed, and reopening makes a fresh one', async () => {
  const H = load();
  H.setDestroyOnDismiss(true);
  H.openConfigureWindow();
  const [first] = H.windows;
  assert.equal(first.visible, true);
  const event = userClose(first);
  assert.equal(event.defaultPrevented, true, 'the close is still ours to handle');
  assert.equal(first.visible, false);
  await tick();
  assert.equal(first.destroyed, true, 'its renderer is freed');
  assert.equal(H.hasMainWindow(), false);

  H.openConfigureWindow();
  assert.equal(H.windows.length, 2);
  assert.equal(H.windows[1].visible, true);
});

test('without a tray the window is only hidden, since nothing could reopen it', async () => {
  const H = load();
  H.setDestroyOnDismiss(false);
  H.openConfigureWindow();
  const [win] = H.windows;
  userClose(win);
  await tick();
  assert.equal(win.visible, false);
  assert.equal(win.destroyed, false);
  assert.equal(H.hasMainWindow(), true);
});

test('a close the user did not make (window not focused) leaves the window alone', async () => {
  for (const platform of ['win32', 'linux']) {
    const H = load();
    H.setDestroyOnDismiss(true);
    H.openConfigureWindow();
    const [win] = H.windows;
    win.focused = false;
    onPlatform(platform, () => userClose(win));
    await tick();
    assert.equal(win.visible, true, platform);
    assert.equal(win.destroyed, false, platform);
  }
});

test('on macOS the close button works on a window behind another app', async () => {
  // Clicking it there does not focus the window first, and it is the only
  // button that puts the window away.
  const H = load();
  H.setDestroyOnDismiss(true);
  H.openConfigureWindow();
  const [win] = H.windows;
  win.focused = false;
  onPlatform('darwin', () => userClose(win));
  await tick();
  assert.equal(win.destroyed, true);
});

test('the system draws its window buttons on every platform', () => {
  // A hidden title bar has none on Windows and Linux without the overlay, and
  // the page has no button of its own that closes the window.
  for (const platform of ['win32', 'linux']) {
    const H = onPlatform(platform, load);
    H.openConfigureWindow();
    const { titleBarStyle, titleBarOverlay } = H.windows[0].options;
    assert.equal(titleBarStyle, 'hidden', platform);
    assert.equal(titleBarOverlay.height, 31, platform);
  }
  const Mac = onPlatform('darwin', load);
  Mac.openConfigureWindow();
  assert.equal(Mac.windows[0].options.titleBarStyle, 'hidden');
  assert.equal(Mac.windows[0].options.titleBarOverlay, undefined);
});

test('the window opens on the tab asked for, and an open one only changes tab', () => {
  const H = load();
  H.openConfigureWindow('access');
  const [win] = H.windows;
  assert.deepEqual(win.loads, [['index.html', 'access']]);
  // The same page with another hash: Chromium does not load it again.
  H.openConfigureWindow('updates');
  assert.deepEqual(win.loads.at(-1), ['index.html', 'updates']);
  // Asked for no tab in particular, the page is left alone.
  H.openConfigureWindow();
  assert.equal(win.loads.length, 2);
  assert.equal(H.windows.length, 1);
});

test('opened again while it starts, the app opens no window; after that it does', () => {
  // macOS starts an app like that after "Quit & Reopen". A window made then asked for
  // its state before anything could answer, and showed an adopted client as pending.
  const H = load();
  H.reopenConfigureWindow();
  assert.equal(H.windows.length, 0);
  H.markStarted();
  H.reopenConfigureWindow();
  H.reopenConfigureWindow();
  assert.equal(H.windows.length, 1);
  assert.equal(H.windows[0].visible, true);
});

test('a quitting app closes the window normally', () => {
  const H = load();
  H.setDestroyOnDismiss(true);
  H.openConfigureWindow();
  H.setAppQuitRequested(true);
  const event = userClose(H.windows[0]);
  assert.equal(event.defaultPrevented, false);
});
