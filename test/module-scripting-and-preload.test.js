const test = require('node:test');
const assert = require('node:assert/strict');
// The real kit: tests stub only the checksums, and ScriptManager also uses its
// shared script launcher and path checks.
const Runtime = require('@showtrak/protocol/runtime');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { loadWithMocks, withMocks, createSilentLogger } = require('./test-helpers');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function localPlatformConfig() {
  if (process.platform === 'win32') {
    return {
      key: 'Windows',
      fileName: 'windows.bat',
      defaultContents: '@echo off\recho hello',
    };
  }
  if (process.platform === 'darwin') {
    return {
      key: 'macOS',
      fileName: 'macos.sh',
      defaultContents: 'echo hello',
    };
  }
  return {
    key: 'Linux',
    fileName: 'linux.sh',
    defaultContents: 'echo hello',
  };
}

test('ScriptManager executes scripts and handles missing scripts', async () => {
  const scriptsDir = tempDir('showtrak-client-scripts-');
  const profileDir = tempDir('showtrak-client-profile-');
  const platform = localPlatformConfig();

  const spawnCalls = [];
  const broadcastEvents = [];
  const childProcessMock = {
    spawn: (command, args) => {
      spawnCalls.push([command, args]);
      return {
        stdout: { on: (event, cb) => event === 'data' && cb(Buffer.from('ok')) },
        stderr: { on: () => {} },
        on: (event, cb) => {
          if (event === 'close') cb(0);
        },
      };
    },
  };
  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js');
  const { Manager } = loadWithMocks(modulePath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../Broadcast': {
      Manager: {
        emit: (event, ...args) => {
          broadcastEvents.push([event, ...args]);
        },
      },
    },
    '../AppData': {
      Manager: {
        GetScriptsDirectory: () => scriptsDir,
        GetProfileDirectory: () => profileDir,
      },
    },
    '@showtrak/protocol/runtime': {
      ...Runtime,
      ChecksumFile: async () => 'sum',
      ChecksumBuffer: () => 'sum',
    },
  });

  await Manager.SetScripts([]);
  assert.equal(
    broadcastEvents.some(([event]) => event === 'ScriptsUpdated'),
    true
  );
  const [missingErr, missingOk] = await Manager.Execute('r1', 'missing');
  assert.equal(missingErr, 'Script not found.');
  assert.equal(missingOk, false);

  const scriptId = 'script-1';
  const unsupportedPlatformKey =
    platform.key === 'Windows' ? 'macOS' : platform.key === 'macOS' ? 'Linux' : 'Windows';
  const scriptFolder = path.join(scriptsDir, scriptId);
  fs.mkdirSync(scriptFolder, { recursive: true });
  const scriptFile = path.join(scriptFolder, platform.fileName);
  fs.writeFileSync(scriptFile, platform.defaultContents, 'utf8');

  await Manager.SetScripts([
    {
      ID: scriptId,
      Name: 'Demo',
      isEnabled: true,
      Platforms: { [platform.key]: platform.fileName },
      Arguments: { [platform.key]: '--flag value' },
      Files: [{ Path: platform.fileName, Type: 'file', Checksum: 'sum' }],
    },
    {
      ID: 'script-disabled',
      Name: 'Other Platform Only',
      isEnabled: true,
      Platforms: { [unsupportedPlatformKey]: 'unsupported-script' },
      Files: [{ Path: 'unsupported-script', Type: 'file', Checksum: 'sum' }],
    },
  ]);

  const trayEntries = Manager.GetTrayScriptEntries();
  assert.equal(trayEntries.length, 2);
  assert.equal(trayEntries[0].Script.ID, scriptId);
  assert.equal(trayEntries[0].Enabled, true);
  assert.equal(trayEntries[1].Script.ID, 'script-disabled');
  assert.equal(trayEntries[1].Enabled, false);
  assert.equal(trayEntries[1].DisabledReason, 'No script is configured for this operating system.');

  const [okErr, ok] = await withMocks({ child_process: childProcessMock }, () =>
    Manager.Execute('r2', scriptId)
  );
  assert.equal(okErr, null);
  assert.equal(ok, true);
  assert.equal(spawnCalls.length, 1);

  await Manager.SetScripts([
    {
      ID: scriptId,
      Name: 'Demo',
      isEnabled: true,
      Platforms: { [platform.key]: 'missing.sh' },
      Files: [{ Path: 'missing.sh', Type: 'file', Checksum: 'sum' }],
    },
  ]);

  const [missingFileErr, missingFileOk] = await Manager.Execute('r3', scriptId);
  assert.equal(missingFileErr, 'Script file for this operating system was not found.');
  assert.equal(missingFileOk, false);

  await Manager.DeleteScripts();
  assert.equal(
    broadcastEvents.some(([event]) => event === 'ScriptsUpdated'),
    true
  );
  assert.equal(Manager.GetTrayScriptEntries().length, 0);
});

test('ScriptManager ConsoleFilter surfaces only matching lines as the status tail', async () => {
  const scriptsDir = tempDir('showtrak-client-scripts-filter-');
  const profileDir = tempDir('showtrak-client-profile-filter-');
  const platform = localPlatformConfig();

  const scriptId = 'filter-script';
  const scriptFolder = path.join(scriptsDir, scriptId);
  fs.mkdirSync(scriptFolder, { recursive: true });
  fs.writeFileSync(path.join(scriptFolder, platform.fileName), platform.defaultContents, 'utf8');

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js');
  const { Manager } = loadWithMocks(modulePath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../AppData': {
      Manager: {
        GetScriptsDirectory: () => scriptsDir,
        GetProfileDirectory: () => profileDir,
      },
    },
    '@showtrak/protocol/runtime': {
      ...Runtime,
      ChecksumFile: async () => 'sum',
      ChecksumBuffer: () => 'sum',
    },
  });

  // A child that emits a chunk whose LAST line does not match the filter, then
  // closes after the 200ms throttle window so the trailing flush fires.
  const makeChild = () => ({
    stdout: {
      on: (event, cb) => {
        if (event === 'data') cb(Buffer.from('KEEP me\nignore this tail\n'));
      },
    },
    stderr: { on: () => {} },
    on: (event, cb) => {
      if (event === 'spawn') cb();
      if (event === 'close') setTimeout(() => cb(0), 260);
    },
  });

  const runWithFilter = async (ConsoleFilter) => {
    const statuses = [];
    await Manager.SetScripts([
      {
        ID: scriptId,
        Name: 'Filtered',
        isEnabled: true,
        Platforms: { [platform.key]: platform.fileName },
        Files: [{ Path: platform.fileName, Type: 'file', Checksum: 'sum' }],
        ConsoleFilter,
      },
    ]);
    await withMocks({ child_process: { spawn: () => makeChild() } }, () =>
      Manager.Execute('req', scriptId, (_p, statusText) => statuses.push(statusText))
    );
    return statuses;
  };

  // No filter → the last non-empty line ("ignore this tail") is surfaced.
  const unfiltered = await runWithFilter({ Mode: 'none', Pattern: '' });
  assert.equal(unfiltered.includes('ignore this tail'), true);
  assert.equal(unfiltered.includes('KEEP me'), false);

  // includes "KEEP" → only the matching line is surfaced, the tail is skipped.
  const filtered = await runWithFilter({ Mode: 'includes', Pattern: 'KEEP' });
  assert.equal(filtered.includes('KEEP me'), true);
  assert.equal(filtered.includes('ignore this tail'), false);

  // includes "KEEP" with Strip → the matched text is removed, leaving "me".
  const stripped = await runWithFilter({ Mode: 'includes', Pattern: 'KEEP', Strip: true });
  assert.equal(stripped.includes('me'), true);
  assert.equal(stripped.includes('KEEP me'), false);
});

test('ScriptManager download, fingerprint, and delete flow', async () => {
  const scriptsDir = tempDir('showtrak-client-scripts-dl-');
  const profileDir = tempDir('showtrak-client-profile-dl-');

  const originalFetch = global.fetch;
  global.fetch = async () => new Response('echo deployed');

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js');
  const { Manager } = loadWithMocks(modulePath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../AppData': {
      Manager: {
        GetScriptsDirectory: () => scriptsDir,
        GetProfileDirectory: () => profileDir,
      },
    },
    '@showtrak/protocol/runtime': {
      ...Runtime,
      // Reports the manifest's declared checksum for the downloaded bytes, so
      // post-download verification passes and this test stays about the
      // download/fingerprint/delete flow.
      ChecksumFile: async () => 'different-sum',
      ChecksumBuffer: () => 'expected',
    },
  });

  try {
    const scripts = [
      {
        ID: 'script-2',
        Name: 'Deploy Script',
        isEnabled: true,
        Platforms: { macOS: 'macos.sh' },
        Arguments: { macOS: '' },
        Files: [
          { Path: 'bin', Type: 'directory' },
          { Path: 'macos.sh', Type: 'file', Checksum: 'expected' },
        ],
      },
    ];

    await Manager.DownloadScripts('127.0.0.1', 8080, scripts);
    const downloadedPath = path.join(scriptsDir, 'script-2', 'macos.sh');
    assert.equal(fs.existsSync(downloadedPath), true);

    const expectedFingerprint = await Manager.GetExpectedDeploymentFingerprint(scripts);
    const appliedFingerprint = await Manager.GetLastAppliedDeploymentFingerprint();
    assert.equal(appliedFingerprint, expectedFingerprint);

    await Manager.DeleteScripts();
    assert.equal(fs.existsSync(downloadedPath), false);
    const afterDelete = await Manager.GetLastAppliedDeploymentFingerprint();
    assert.equal(afterDelete, null);
  } finally {
    global.fetch = originalFetch;
  }
});

test('ScriptManager handles invalid configs and launcher errors', async () => {
  const scriptsDir = tempDir('showtrak-client-scripts-err-');
  const profileDir = tempDir('showtrak-client-profile-err-');
  const platform = localPlatformConfig();

  const originalFetch = global.fetch;
  global.fetch = async () => new Response('', { status: 500, statusText: 'Internal Error' });

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'ScriptManager', 'index.js');
  const { Manager } = loadWithMocks(modulePath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../AppData': {
      Manager: {
        GetScriptsDirectory: () => scriptsDir,
        GetProfileDirectory: () => profileDir,
      },
    },
    '@showtrak/protocol/runtime': {
      ...Runtime,
      ChecksumFile: async () => 'same-sum',
      ChecksumBuffer: () => 'expected',
    },
  });

  try {
    const badScripts = [
      null,
      { ID: '', Name: 'invalid-id' },
      { ID: 'bad-parse', isValid: false, ParseError: 'Broken JSON' },
      {
        ID: 'bad-download',
        Name: 'Bad Download',
        Files: [{ Path: 'macos.sh', Type: 'file', Checksum: 'expected' }],
      },
    ];

    await assert.rejects(async () => {
      await Manager.DownloadScripts('127.0.0.1', 8081, badScripts);
    }, /Invalid command JSON|Failed to download/);

    const scriptId = 'script-exec-errors';
    await Manager.SetScripts([
      {
        ID: scriptId,
        Name: 'No Path',
        Platforms: {},
      },
    ]);
    const [noPathErr, noPathSuccess] = await Manager.Execute('r-no-path', scriptId);
    assert.equal(noPathErr, 'No script is configured for this operating system.');
    assert.equal(noPathSuccess, false);

    await Manager.SetScripts([
      {
        ID: scriptId,
        Name: 'Missing Directory',
        Platforms: { [platform.key]: platform.fileName },
      },
    ]);
    const [missingDirErr, missingDirSuccess] = await Manager.Execute('r-missing-dir', scriptId);
    assert.equal(missingDirErr, 'Script path does not exist.');
    assert.equal(missingDirSuccess, false);

    const scriptFolder = path.join(scriptsDir, scriptId);
    fs.mkdirSync(scriptFolder, { recursive: true });
    fs.writeFileSync(path.join(scriptFolder, platform.fileName), platform.defaultContents, 'utf8');

    await Manager.SetScripts([
      {
        ID: scriptId,
        Name: 'Spawn Error',
        Platforms: { [platform.key]: platform.fileName },
      },
    ]);

    const [spawnErr, spawnSuccess] = await withMocks(
      {
        child_process: {
          spawn: () => ({
            stdout: { on: () => {} },
            stderr: { on: () => {} },
            on: (event, cb) => {
              if (event === 'error') cb(new Error('spawn failed'));
            },
          }),
        },
      },
      () => Manager.Execute('r-spawn-fail', scriptId)
    );
    // The real reason reaches the operator, not a generic placeholder.
    assert.equal(spawnErr, 'spawn failed');
    assert.equal(spawnSuccess, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('preload exposes safe API wrappers and subscriptions', async () => {
  let exposedName = null;
  let exposedAPI = null;
  const invoked = [];
  const listeners = new Map();

  const modulePath = path.join(__dirname, '..', 'dist', 'preload.js');
  loadWithMocks(modulePath, {
    electron: {
      contextBridge: {
        exposeInMainWorld: (name, api) => {
          exposedName = name;
          exposedAPI = api;
        },
      },
      ipcRenderer: {
        invoke: async (channel, ...args) => {
          invoked.push([channel, args]);
          return { channel, args };
        },
        on: (channel, handler) => {
          listeners.set(channel, handler);
        },
        removeListener: (channel, handler) => {
          const current = listeners.get(channel);
          if (current === handler) listeners.delete(channel);
        },
      },
    },
  });

  assert.equal(exposedName, 'API');
  const versionResponse = await exposedAPI.GetVersion();
  assert.equal(versionResponse.channel, 'GetVersion');

  await exposedAPI.Loaded();
  await exposedAPI.Shutdown();
  await exposedAPI.Minimise();
  await exposedAPI.ResetClientFactoryDefaults();
  await exposedAPI.CheckForAppUpdates();
  await exposedAPI.InstallAppUpdate();
  await exposedAPI.SetTerminalAllowed(false);
  assert.equal(invoked.length, 8);
  assert.deepEqual(invoked.at(-1), ['Terminal:SetAllowed', [false]]);
  await exposedAPI.SetFileManagementAllowed(false);
  assert.deepEqual(invoked.at(-1), ['FileManagement:SetAllowed', [false]]);
  await exposedAPI.GetBlockedFolders();
  assert.deepEqual(invoked.at(-1), ['FileManagement:BlockedFolders', []]);
  await exposedAPI.OpenFolderPage();
  assert.deepEqual(invoked.at(-1), ['FileManagement:OpenFolderPage', []]);
  await exposedAPI.GetNetworkUsage();
  assert.deepEqual(invoked.at(-1), ['Network:Usage', []]);

  let profilePayload = null;
  const unsubscribeProfile = exposedAPI.SetProfile((profile) => {
    profilePayload = profile;
  });
  listeners.get('SetProfile')({}, { UUID: 'u1' });
  assert.deepEqual(profilePayload, { UUID: 'u1' });

  let updatePayload = null;
  const unsubscribeUpdate = exposedAPI.OnAppUpdateStatus((status) => {
    updatePayload = status;
  });
  listeners.get('AppUpdate:Status')({}, { state: 'checking' });
  assert.deepEqual(updatePayload, { state: 'checking' });

  let processPayload = null;
  const unsubscribeProcess = exposedAPI.OnProcessMonitorStatus((status) => {
    processPayload = status;
  });
  listeners.get('ProcessMonitorStatus')({}, { State: 'ok' });
  assert.deepEqual(processPayload, { State: 'ok' });

  let recoveryPayload = null;
  const unsubscribeRecovery = exposedAPI.OnServerRecoveryStatus((status) => {
    recoveryPayload = status;
  });
  listeners.get('ServerRecoveryStatus')({}, { State: 'Discovering' });
  assert.deepEqual(recoveryPayload, { State: 'Discovering' });

  unsubscribeProfile();
  unsubscribeUpdate();
  unsubscribeProcess();
  unsubscribeRecovery();

  assert.equal(listeners.has('SetProfile'), false);

  assert.throws(() => exposedAPI.SetProfile('not-a-function'), /must be a function/);
});
