const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

// What the guided setup asks of macOS (src/Modules/RemoteDesktop/setup.ts).

const MODULE = path.join(__dirname, '..', 'dist', 'Modules', 'RemoteDesktop', 'setup.js');

/** The module over an Electron on which `Allowed` is whether the screen may be recorded. */
function load({ Allowed = false } = {}) {
  const Calls = [];
  const app = {
    relaunch: () => Calls.push('relaunch'),
    quit: () => Calls.push('quit'),
  };
  const { OpenPermission, TestPicture, Restart } = loadWithMocks(MODULE, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    electron: {
      app,
      desktopCapturer: {
        getSources: async () => {
          Calls.push('capture');
          if (!Allowed) throw new Error('Failed to get sources.');
          if (Allowed === 'hangs') return new Promise(() => {});
          return Allowed === 'black' ? [] : [{ display_id: '7', thumbnail: picture }];
        },
      },
      shell: { openExternal: async (Url) => Calls.push(Url.split('?')[1]) },
      systemPreferences: {
        isTrustedAccessibilityClient: (Prompt) => {
          Calls.push(`accessibility ${Prompt}`);
          return false;
        },
      },
    },
  });
  return { OpenPermission, TestPicture, Restart, Calls, take: () => Calls.splice(0) };
}
const picture = {
  isEmpty: () => false,
  getSize: () => ({ width: 2, height: 1 }),
  toBitmap: () => Buffer.alloc(8),
  toJPEG: () => Buffer.alloc(1),
};

test('for the screen macOS is asked first, and its own message opens the page', async () => {
  const H = load();
  await H.OpenPermission('screen-recording');
  assert.deepEqual(H.take(), ['capture'], 'not opened from here as well');
  await H.OpenPermission('screen-recording');
  assert.deepEqual(H.take(), ['Privacy_ScreenCapture'], 'there was no message, or it is gone');
});

test('for Accessibility a look is enough to be listed, and nothing is asked', async () => {
  const H = load();
  await H.OpenPermission('accessibility');
  assert.deepEqual(H.take(), ['accessibility false', 'Privacy_Accessibility']);
});

test('a test picture that does not come is an error, and so is one that takes too long', async (t) => {
  await load({ Allowed: true }).TestPicture('7');
  await assert.rejects(load({ Allowed: 'black' }).TestPicture('7'), /no picture/);
  await assert.rejects(load({ Allowed: true }).TestPicture('8'), /no picture/, 'of that monitor');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Slow = load({ Allowed: 'hangs' }).TestPicture('7');
  t.mock.timers.tick(15_000);
  await assert.rejects(Slow, /did not answer/);
});

test('a restart leaves by the ordinary way out', () => {
  const H = load();
  H.Restart();
  assert.deepEqual(H.Calls, ['relaunch', 'quit']);
});
