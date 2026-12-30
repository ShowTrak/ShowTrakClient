// src/main/app-updater.ts
//
// Before main.ts was decomposed this logic sat inside a 1,652-line file at ~51%
// coverage and could not be loaded on its own. It decides whether a client in the
// field successfully self-updates or bricks itself trying, and the LAN path in
// particular reports success/failure back to the operator's execution panel - so
// "reported success but did not update" is the failure mode that matters.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks, withMocks } = require('./test-helpers');

const MODULE_PATH = path.join(__dirname, '..', 'dist', 'main', 'app-updater.js');

const silentLogger = {
  log: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  success: () => {},
  silent: () => {},
};

/**
 * Load app-updater with a controllable environment.
 *
 * @param isPackaged        app.isPackaged - gates the real updater paths
 * @param version           Config.Application.Version, for the LAN version check
 * @param pushes            collects PushToRenderer calls
 */
function buildMocks({
  isPackaged = true,
  version = '3.14.0',
  pushes = [],
  channel = 'stable',
  feedCalls = [],
  updater = {},
  windowCalls = [],
  downloads = [],
} = {}) {
  // electron-updater must be mocked, not just electron: it dereferences
  // app.getVersion() the moment its `autoUpdater` getter is touched, so the real
  // package cannot be constructed outside a running Electron main process. Its
  // API surface is verified separately against a real Electron by
  // scripts/electron-api-probe.js.
  const electronUpdaterMock = {
    autoUpdater: {
      on: () => {},
      setFeedURL: (Options) => feedCalls.push(Options),
      checkForUpdates: async () => ({}),
      quitAndInstall: () => {},
      autoDownload: false,
      autoInstallOnAppQuit: false,
      allowDowngrade: false,
      allowPrerelease: true,
      updateConfigPath: '',
      ...updater,
    },
  };

  return {
    electron: {
      app: { isPackaged, getVersion: () => version },
      autoUpdater: {
        on: () => {},
        setFeedURL: () => {},
        checkForUpdates: () => {},
        quitAndInstall: () => {},
      },
    },
    'electron-updater': electronUpdaterMock,
    '../Modules/Logger': { CreateLogger: () => silentLogger },
    '../Modules/NetworkUsage': { Manager: { Add: ({ Received }) => downloads.push(Received) } },
    '../Modules/UpdateChannel': { Manager: { Get: () => channel } },
    '../Modules/Config': { Config: { Application: { Version: version, Name: 'ShowTrak Client' } } },
    './renderer-bus': {
      PushToRenderer: (channel, payload) => pushes.push([channel, payload]),
    },
    './tray': { destroyTray: () => {}, hasTray: () => false },
    './app-window': {
      hasMainWindow: () => false,
      isAppQuitRequested: () => false,
      openConfigureWindow: (tab) => windowCalls.push(tab ? `open ${tab}` : 'open'),
      removeCloseGuard: () => {},
      setAppQuitRequested: () => {},
    },
  };
}

/**
 * Load app-updater AND run the test body with the mocks still installed.
 *
 * This has to wrap the body, not just the load. ensureAutoUpdater() does a LAZY
 * `require('electron-updater')` inside a function - deliberately, because that
 * package dereferences app.getVersion() at construction and cannot be loaded
 * outside a running Electron main process. loadWithMocks restores Module._load
 * as soon as the initial require returns, so a lazy require executed later in
 * the test would resolve to the REAL electron-updater and throw. Keeping the
 * mocks installed for the whole body is what makes the updater paths reachable.
 */
async function withUpdater(options, run) {
  const mocks = buildMocks(options);
  return withInstallation(options, () =>
    withMocks(mocks, () => run(loadWithMocks(MODULE_PATH, mocks)))
  );
}

/**
 * Run `body` as a given kind of installation: `platform` stands in for
 * process.platform, and `appImage` for the APPIMAGE environment variable (null
 * for unset), which is how a Linux build knows it is an AppImage.
 *
 * By default the platform is the real one and APPIMAGE is set, so every test
 * that does not say otherwise runs as an installation that can update itself,
 * on a Linux CI runner as much as on a developer's Mac.
 */
async function withInstallation(
  { platform = process.platform, appImage = '/opt/ShowTrakClient.AppImage' } = {},
  body
) {
  const OriginalPlatform = process.platform;
  const HadAppImage = Object.prototype.hasOwnProperty.call(process.env, 'APPIMAGE');
  const OriginalAppImage = process.env.APPIMAGE;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  if (appImage === null) delete process.env.APPIMAGE;
  else process.env.APPIMAGE = appImage;
  try {
    return await body();
  } finally {
    Object.defineProperty(process, 'platform', { value: OriginalPlatform, configurable: true });
    if (HadAppImage) process.env.APPIMAGE = OriginalAppImage;
    else delete process.env.APPIMAGE;
  }
}

/** A Linux .deb, .rpm or .zip install: not an AppImage, so it cannot update itself. */
const LINUX_PACKAGE = { platform: 'linux', appImage: null };

/**
 * An electron-updater stand-in that records what was asked of it and lets a
 * test fire its events (`emit('update-downloaded', info)`).
 */
function recordingUpdater(calls = []) {
  const handlers = new Map();
  return {
    calls,
    emit: (event, ...args) => handlers.get(event)?.(...args),
    updater: {
      on: (event, handler) => handlers.set(event, handler),
      checkForUpdates: async () => {
        calls.push('check');
        return {};
      },
      quitAndInstall: () => calls.push('install'),
    },
  };
}

test('mapUpdaterStateToProgress maps every state the LAN panel can show', async () => {
  await withUpdater({}, async ({ mapUpdaterStateToProgress }) => {
    assert.deepEqual(mapUpdaterStateToProgress({ state: 'checking' }), [5, 'Checking for updates']);
    assert.deepEqual(mapUpdaterStateToProgress({ state: 'available' }), [15, 'Update available']);
    assert.deepEqual(mapUpdaterStateToProgress({ state: 'downloaded' }), [100, 'Downloaded']);
    assert.deepEqual(mapUpdaterStateToProgress({ state: 'installing' }), [
      100,
      'Installing update',
    ]);
    assert.deepEqual(mapUpdaterStateToProgress({ state: 'none' }), [100, 'Already up to date']);

    // Case is normalised, so a differently-cased state from either updater still maps.
    assert.deepEqual(mapUpdaterStateToProgress({ state: 'CHECKING' }), [5, 'Checking for updates']);

    // Unknown / missing state must not read as progress.
    assert.deepEqual(mapUpdaterStateToProgress({ state: 'wat' }), [0, 'Waiting']);
    assert.deepEqual(mapUpdaterStateToProgress({}), [0, 'Waiting']);
    assert.deepEqual(mapUpdaterStateToProgress(), [0, 'Waiting']);
  });
});

test('download progress is clamped and rounded, never NaN', async () => {
  await withUpdater({}, async ({ mapUpdaterStateToProgress }) => {
    const pct = (percent) => mapUpdaterStateToProgress({ state: 'downloading', percent })[0];

    assert.equal(pct(0), 0);
    assert.equal(pct(42.4), 42);
    assert.equal(pct(42.6), 43);
    assert.equal(pct(100), 100);
    // A bad percent must not escape as NaN into a progress bar.
    assert.equal(pct(-5), 0);
    assert.equal(pct(1000), 100);
    assert.equal(pct('abc'), 0);
    assert.equal(pct(undefined), 0);
    assert.equal(pct(Infinity), 0);

    assert.equal(
      mapUpdaterStateToProgress({ state: 'downloading', percent: 37 })[1],
      'Downloading 37%'
    );
  });
});

test('an error state surfaces the error text, falling back to a generic label', async () => {
  await withUpdater({}, async ({ mapUpdaterStateToProgress }) => {
    assert.deepEqual(mapUpdaterStateToProgress({ state: 'error', error: 'disk full' }), [
      0,
      'disk full',
    ]);
    assert.deepEqual(mapUpdaterStateToProgress({ state: 'error' }), [0, 'Update error']);
  });
});

test('normalizeVersionToken makes version comparison tolerant of tag spelling', async () => {
  await withUpdater({}, async ({ normalizeVersionToken }) => {
    // The point of this: a server may ask for "v3.14.0" while the app reports
    // "3.14.0". Treating those as different would report a phantom update failure.
    assert.equal(normalizeVersionToken('v3.14.0'), '3.14.0');
    assert.equal(normalizeVersionToken('V3.14.0'), '3.14.0');
    assert.equal(normalizeVersionToken('  3.14.0  '), '3.14.0');
    assert.equal(normalizeVersionToken('3.14.0-BETA'), '3.14.0-beta');
    assert.equal(normalizeVersionToken(null), '');
    assert.equal(normalizeVersionToken(undefined), '');
  });
});

test('isSquirrelWindows is false on non-Windows platforms', async () => {
  await withUpdater({}, async ({ isSquirrelWindows }) => {
    if (process.platform === 'win32') {
      // On Windows the answer depends on whether Update.exe sits above the binary,
      // which is a property of the install, not of this code.
      assert.equal(typeof isSquirrelWindows(), 'boolean');
    } else {
      assert.equal(isSquirrelWindows(), false);
    }
  });
});

test('sendAppUpdateStatus records the status and pushes it to the renderer', async () => {
  const pushes = [];
  await withUpdater({ pushes }, async ({ sendAppUpdateStatus, getAppUpdateStatus }) => {
    assert.equal(getAppUpdateStatus(), null);

    sendAppUpdateStatus({ state: 'checking' });
    assert.deepEqual(getAppUpdateStatus(), { state: 'checking' });
    assert.deepEqual(pushes, [['AppUpdate:Status', { state: 'checking' }]]);

    sendAppUpdateStatus({ state: 'downloading', percent: 50 });
    assert.deepEqual(getAppUpdateStatus(), { state: 'downloading', percent: 50 });
    assert.equal(pushes.length, 2);
  });
});

test("what an update downloads is counted as this app's own traffic", async () => {
  // Chromium fetches it, so the sockets NetworkUsage watches never see it.
  const downloads = [];
  const handlers = {};
  const updater = { on: (event, handler) => (handlers[event] = handler) };
  await withUpdater(
    { isPackaged: true, platform: 'darwin', updater, downloads },
    async ({ checkForUpdatesFromRenderer }) => {
      await checkForUpdatesFromRenderer();
      handlers['download-progress']({ percent: 50, delta: 4096, transferred: 4096, total: 8000 });
      handlers['download-progress']({ percent: 100, delta: 3904, transferred: 8000, total: 8000 });
    }
  );
  assert.deepEqual(downloads, [4096, 3904]);
});

test('an unpackaged build refuses a remote self-update instead of pretending', async () => {
  await withUpdater({ isPackaged: false }, async ({ handleRemoteUpdateRequest }) => {
    let reported = 'not called';
    await handleRemoteUpdateRequest((err) => {
      reported = err;
    });
    assert.match(String(reported), /not packaged/i);
  });
});

test('a LAN update with no feed URL fails fast', async () => {
  await withUpdater({ isPackaged: true }, async ({ handleRemoteLanUpdateRequest }) => {
    let reported = 'not called';
    await handleRemoteLanUpdateRequest({}, undefined, (err) => {
      reported = err;
    });
    assert.match(String(reported), /Missing LAN update feed URL/);
  });
});

test('an unpackaged build refuses a LAN update', async () => {
  await withUpdater({ isPackaged: false }, async ({ handleRemoteLanUpdateRequest }) => {
    let reported = 'not called';
    await handleRemoteLanUpdateRequest(
      { FeedURL: 'http://10.0.0.1:3000/updates/' },
      undefined,
      (err) => {
        reported = err;
      }
    );
    assert.match(String(reported), /not packaged/i);
  });
});

test('a LAN update reaching "downloaded" reports success', async () => {
  const pushes = [];
  await withUpdater({ pushes }, async ({ handleRemoteLanUpdateRequest, sendAppUpdateStatus }) => {
    const progress = [];
    let reported = 'not called';
    const done = handleRemoteLanUpdateRequest(
      { FeedURL: 'http://10.0.0.1:3000/updates/client/latest/' },
      (percent, text) => progress.push([percent, text]),
      (err) => {
        reported = err;
      }
    );

    // performUpdateCheck's real work is stubbed out (the electron autoUpdater mock
    // does nothing), so drive the session the way the updater's events would.
    await new Promise((resolve) => setImmediate(resolve));
    sendAppUpdateStatus({ state: 'downloading', percent: 40 });
    sendAppUpdateStatus({ state: 'downloaded' });
    await done;

    assert.equal(reported, null, 'a completed download must report success');
    // The initial 'checking' tick plus the two driven states.
    assert.deepEqual(progress[0], [5, 'Checking for updates']);
    assert.ok(
      progress.some(([p, t]) => p === 40 && t === 'Downloading 40%'),
      `expected a 40% progress tick, got ${JSON.stringify(progress)}`
    );
    assert.deepEqual(progress.at(-1), [100, 'Downloaded']);
  });
});

test('a LAN update that errors reports the error text back to the server', async () => {
  await withUpdater({}, async ({ handleRemoteLanUpdateRequest, sendAppUpdateStatus }) => {
    let reported = 'not called';
    const done = handleRemoteLanUpdateRequest(
      { FeedURL: 'http://10.0.0.1:3000/updates/' },
      undefined,
      (err) => {
        reported = err;
      }
    );
    await new Promise((resolve) => setImmediate(resolve));
    sendAppUpdateStatus({ state: 'error', error: 'signature mismatch' });
    await done;

    assert.match(String(reported), /signature mismatch/);
  });
});

test('"already up to date" is success when no specific version was requested', async () => {
  await withUpdater(
    { version: '3.14.0' },
    async ({ handleRemoteLanUpdateRequest, sendAppUpdateStatus }) => {
      let reported = 'not called';
      const done = handleRemoteLanUpdateRequest(
        { FeedURL: 'http://10.0.0.1:3000/updates/' },
        undefined,
        (err) => {
          reported = err;
        }
      );
      await new Promise((resolve) => setImmediate(resolve));
      sendAppUpdateStatus({ state: 'none' });
      await done;

      assert.equal(reported, null);
    }
  );
});

test('"already up to date" is success when we are already ON the requested version', async () => {
  await withUpdater(
    { version: '3.14.0' },
    async ({ handleRemoteLanUpdateRequest, sendAppUpdateStatus }) => {
      let reported = 'not called';
      const done = handleRemoteLanUpdateRequest(
        { FeedURL: 'http://10.0.0.1:3000/updates/', ReleaseVersion: 'v3.14.0' },
        undefined,
        (err) => {
          reported = err;
        }
      );
      await new Promise((resolve) => setImmediate(resolve));
      sendAppUpdateStatus({ state: 'none' });
      await done;

      assert.equal(reported, null, 'v3.14.0 and 3.14.0 must compare equal');
    }
  );
});

test('"already up to date" is a FAILURE when a different version was requested', async () => {
  await withUpdater(
    { version: '3.14.0' },
    async ({ handleRemoteLanUpdateRequest, sendAppUpdateStatus }) => {
      let reported = 'not called';
      const done = handleRemoteLanUpdateRequest(
        { FeedURL: 'http://10.0.0.1:3000/updates/', ReleaseVersion: '3.15.0' },
        undefined,
        (err) => {
          reported = err;
        }
      );
      await new Promise((resolve) => setImmediate(resolve));
      sendAppUpdateStatus({ state: 'none' });
      await done;

      assert.match(String(reported), /3\.15\.0.*unavailable/i);
    }
  );
});

test('a throwing progress callback does not fail the update', async () => {
  await withUpdater({}, async ({ handleRemoteLanUpdateRequest, sendAppUpdateStatus }) => {
    let reported = 'not called';
    const done = handleRemoteLanUpdateRequest(
      { FeedURL: 'http://10.0.0.1:3000/updates/' },
      () => {
        throw new Error('socket closed');
      },
      (err) => {
        reported = err;
      }
    );
    await new Promise((resolve) => setImmediate(resolve));
    sendAppUpdateStatus({ state: 'downloaded' });
    await done;

    assert.equal(reported, null);
  });
});

test('installUpdate on an unpackaged build reports installing then installed', async () => {
  const pushes = [];
  await withUpdater({ isPackaged: false, pushes }, async ({ installUpdate }) => {
    installUpdate();
    assert.deepEqual(pushes.at(-1), ['AppUpdate:Status', { state: 'installing' }]);

    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.deepEqual(pushes.at(-1), ['AppUpdate:Status', { state: 'installed' }]);
  });
});

// --- Update channels ----------------------------------------------------------

// The channel tests below follow electron-updater, the updater macOS and Linux
// use. On Windows the module turns to Squirrel instead whenever an Update.exe
// sits above the running program (isSquirrelWindows), so what they would see
// there depends on where node.exe happens to be installed.
const ELECTRON_UPDATER_ONLY =
  process.platform === 'win32' &&
  'follows electron-updater; on Windows the updater chosen depends on where node.exe is installed';

/** Run `body` with global fetch answering the GitHub releases list. */
async function withReleases(Releases, body) {
  const Original = globalThis.fetch;
  const Asked = [];
  globalThis.fetch = async (Url) => {
    Asked.push(String(Url));
    if (Releases instanceof Error) throw Releases;
    return { ok: true, status: 200, json: async () => Releases };
  };
  try {
    return await body(Asked);
  } finally {
    globalThis.fetch = Original;
  }
}

test(
  'the beta channel checks against the newest release of any kind',
  { skip: ELECTRON_UPDATER_ONLY },
  async () => {
    const feedCalls = [];
    const updater = {};
    await withReleases(
      [{ tag_name: 'v3.28.2' }, { tag_name: 'v3.29.0-beta.1', prerelease: true }],
      async (Asked) => {
        await withUpdater(
          { channel: 'beta', feedCalls, updater },
          async ({ performUpdateCheck }) => {
            await performUpdateCheck();
          }
        );
        assert.deepEqual(Asked, [
          'https://api.github.com/repos/ShowTrak/ShowTrakClient/releases?per_page=30',
        ]);
      }
    );
    assert.deepEqual(feedCalls, [
      {
        provider: 'generic',
        url: 'https://github.com/ShowTrak/ShowTrakClient/releases/download/v3.29.0-beta.1/',
      },
    ]);
  }
);

test(
  'the stable channel keeps the GitHub feed and never takes a pre-release',
  { skip: ELECTRON_UPDATER_ONLY },
  async () => {
    const feedCalls = [];
    let Updater;
    await withReleases(new Error('must not be asked'), async (Asked) => {
      await withUpdater({ channel: 'stable', feedCalls }, async (mod) => {
        await mod.performUpdateCheck();
        Updater = require('electron-updater').autoUpdater;
      });
      assert.deepEqual(Asked, [], 'stable does not look the release list up');
    });
    assert.deepEqual(feedCalls, []);
    // Even if the installed build is itself a beta (which turns this on by default).
    assert.equal(Updater.allowPrerelease, false);
  }
);

test(
  'a failed beta lookup falls back to the stable feed instead of failing the check',
  { skip: ELECTRON_UPDATER_ONLY },
  async () => {
    const feedCalls = [];
    const pushes = [];
    await withReleases(new Error('offline'), async () => {
      await withUpdater({ channel: 'beta', feedCalls, pushes }, async ({ performUpdateCheck }) => {
        await performUpdateCheck();
      });
    });
    assert.deepEqual(feedCalls, []);
    assert.equal(
      pushes.some(([, Payload]) => Payload && Payload.state === 'error'),
      false,
      'the check itself did not fail'
    );
  }
);

test(
  'an update the server pushes over the LAN ignores the channel',
  { skip: ELECTRON_UPDATER_ONLY },
  async () => {
    const feedCalls = [];
    await withReleases(new Error('must not be asked'), async (Asked) => {
      await withUpdater({ channel: 'beta', feedCalls }, async ({ performUpdateCheck }) => {
        await performUpdateCheck({ FeedURL: 'http://10.0.0.1:3000/updates/client/latest/' });
      });
      assert.deepEqual(Asked, []);
    });
    assert.deepEqual(feedCalls, [
      { provider: 'generic', url: 'http://10.0.0.1:3000/updates/client/latest/' },
    ]);
  }
);

// --- The tray's "Check for Updates" -------------------------------------------
//
// These two follow electron-updater as well, and are skipped on Windows for the
// reason the channel tests are (ELECTRON_UPDATER_ONLY).

test(
  'a check from the tray opens the config window, then checks exactly as its button does',
  { skip: ELECTRON_UPDATER_ONLY },
  async () => {
    const calls = [];
    const pushes = [];
    const { updater, emit } = recordingUpdater(calls);
    let statusAtCheck = null;
    let loaded = null;
    const check = updater.checkForUpdates;
    updater.checkForUpdates = async () => {
      statusAtCheck = loaded.getAppUpdateStatus();
      return check();
    };
    await withUpdater(
      { updater, pushes, windowCalls: calls },
      async ({ checkForUpdatesFromTray, ...mod }) => {
        loaded = mod;
        await checkForUpdatesFromTray();
        assert.deepEqual(
          calls,
          ['open updates', 'check'],
          'the window is opened before the check starts'
        );
        // A window still loading missed the push; it reads this when it loads.
        assert.deepEqual(statusAtCheck, { state: 'checking' });

        // The tray used to stop here: downloaded, and never installed.
        emit('update-downloaded', { version: '9.9.9' });
        assert.deepEqual(calls, ['open updates', 'check', 'install']);
        assert.deepEqual(pushes.at(-1), ['AppUpdate:Status', { state: 'installing' }]);
      }
    );
  }
);

test(
  'a check from the tray still runs when the config window cannot be opened',
  { skip: ELECTRON_UPDATER_ONLY },
  async () => {
    const calls = [];
    const { updater } = recordingUpdater(calls);
    const mocks = buildMocks({ updater });
    mocks['./app-window'].openConfigureWindow = () => {
      throw new Error('no display');
    };
    await withInstallation({}, () =>
      withMocks(mocks, async () => {
        await loadWithMocks(MODULE_PATH, mocks).checkForUpdatesFromTray();
      })
    );
    assert.deepEqual(calls, ['check']);
  }
);

// --- Installations that cannot update themselves ------------------------------

test('only a Linux installation that is not an AppImage cannot update itself', async () => {
  await withUpdater({}, async ({ cannotSelfUpdate }) => {
    assert.equal(cannotSelfUpdate('linux', {}), true, 'a .deb, .rpm or .zip install');
    assert.equal(cannotSelfUpdate('linux', { APPIMAGE: '' }), true);
    assert.equal(cannotSelfUpdate('linux', { APPIMAGE: '/opt/ShowTrakClient.AppImage' }), false);
    assert.equal(cannotSelfUpdate('win32', {}), false);
    assert.equal(cannotSelfUpdate('darwin', {}), false);
    // An AppImage's variable means nothing on the other platforms.
    assert.equal(cannotSelfUpdate('darwin', { APPIMAGE: '/x' }), false);
  });
  // With nothing passed it reads the process it is running in.
  await withUpdater(LINUX_PACKAGE, async ({ cannotSelfUpdate }) => {
    assert.equal(cannotSelfUpdate(), true);
  });
  await withUpdater({ platform: 'linux' }, async ({ cannotSelfUpdate }) => {
    assert.equal(cannotSelfUpdate(), false);
  });
});

test('the reason given uses plain hyphens and says what to do instead', async () => {
  await withUpdater({}, async ({ SELF_UPDATE_UNAVAILABLE_MESSAGE }) => {
    assert.equal(
      SELF_UPDATE_UNAVAILABLE_MESSAGE,
      'This Linux package cannot update itself. Download the new package from showtrak.co.uk and install it.'
    );
    assert.doesNotMatch(SELF_UPDATE_UNAVAILABLE_MESSAGE, /[\u2013\u2014]/);
  });
});

for (const [Name, Entry] of [
  ['the config window', 'checkForUpdatesFromRenderer'],
  ['the tray', 'checkForUpdatesFromTray'],
]) {
  test(`on a Linux package a check from ${Name} ends at once with the reason`, async () => {
    const calls = [];
    const pushes = [];
    const { updater } = recordingUpdater(calls);
    await withUpdater({ ...LINUX_PACKAGE, updater, pushes, windowCalls: calls }, async (mod) => {
      await mod[Entry]();
      assert.deepEqual(mod.getAppUpdateStatus(), {
        state: 'error',
        error: mod.SELF_UPDATE_UNAVAILABLE_MESSAGE,
        info: { reason: 'linux_updates_unavailable' },
      });
    });
    // The updater is never asked (it would say nothing, for ever), and the
    // panel is never left at "checking".
    assert.deepEqual(calls, Entry === 'checkForUpdatesFromTray' ? ['open updates'] : []);
    assert.deepEqual(
      pushes.map(([, Payload]) => Payload.state),
      ['error']
    );
  });
}

test('on a Linux package a server-requested update is refused at once with the reason', async () => {
  const calls = [];
  const pushes = [];
  const { updater } = recordingUpdater(calls);
  await withUpdater(
    { ...LINUX_PACKAGE, updater, pushes },
    async ({ handleRemoteUpdateRequest, SELF_UPDATE_UNAVAILABLE_MESSAGE }) => {
      let reported = 'not called';
      await handleRemoteUpdateRequest((err) => {
        reported = err;
      });
      // A string is how every server reads a failed request; null would be success.
      assert.equal(reported, SELF_UPDATE_UNAVAILABLE_MESSAGE);
    }
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(pushes, []);
});

test('on a Linux package a LAN update is refused at once with the reason', async () => {
  const calls = [];
  const progress = [];
  const { updater } = recordingUpdater(calls);
  await withUpdater(
    { ...LINUX_PACKAGE, updater },
    async ({ handleRemoteLanUpdateRequest, SELF_UPDATE_UNAVAILABLE_MESSAGE }) => {
      let reported = 'not called';
      // Awaited with nothing driving the updater: before, this never settled.
      await handleRemoteLanUpdateRequest(
        { FeedURL: 'http://10.0.0.1:3000/updates/client/latest/', ReleaseVersion: '3.33.0' },
        (percent, text) => progress.push([percent, text]),
        (err) => {
          reported = err;
        }
      );
      assert.equal(reported, SELF_UPDATE_UNAVAILABLE_MESSAGE);
    }
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(progress, [], 'no "Checking for updates" tick before the refusal');
});

test('a Linux AppImage still checks and takes a LAN update', async () => {
  const calls = [];
  const { updater } = recordingUpdater(calls);
  await withUpdater(
    { platform: 'linux', updater },
    async ({ checkForUpdatesFromRenderer, handleRemoteLanUpdateRequest, sendAppUpdateStatus }) => {
      await checkForUpdatesFromRenderer();
      assert.deepEqual(calls, ['check']);

      let reported = 'not called';
      const done = handleRemoteLanUpdateRequest(
        { FeedURL: 'http://10.0.0.1:3000/updates/client/latest/' },
        undefined,
        (err) => {
          reported = err;
        }
      );
      await new Promise((resolve) => setImmediate(resolve));
      sendAppUpdateStatus({ state: 'downloaded' });
      await done;
      assert.equal(reported, null);
    }
  );
});
