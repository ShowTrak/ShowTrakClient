// forge.config.ts, read the way Electron Forge reads it.
//
// The config is TypeScript that Forge transpiles on the fly (through jiti), and
// nothing else in the build loads it: a broken import or a hook that throws only
// surfaces when someone runs `npm run make`, usually on a release runner. So
// these tests go through Forge's OWN loader, which also resolves the plugins and
// runs their resolveForgeConfig hooks, exactly as a packaging run would; then
// they run the two packaging hooks against staged trees in a temp dir.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const REPO = path.join(__dirname, '..');
// The icon of this version: a beta has another one (test/app-icon.test.js).
const AppIcon = require('../shared/scripts/lib/beta-art').appIcon(REPO, 'ShowTrak/ShowTrakClient');
// What the Linux packages run once they have been removed.
const AFTER_REMOVE = path.join(REPO, 'build', 'linux', 'after-remove.sh');
const FORGE_LOADER = path.join(
  REPO,
  'node_modules',
  '@electron-forge',
  'core',
  'dist',
  'util',
  'forge-config.js'
);

// The config reads these when it is evaluated. Clear them so the in-process load
// below is the plain, unsigned build whatever the developer's shell exports.
const SIGNING_ENV = [
  'APPLE_SIGN_IDENTITY',
  'APPLE_KEYCHAIN_PATH',
  'APPLE_API_KEY_PATH',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER_ID',
];
for (const Name of SIGNING_ENV) delete process.env[Name];

/** Forge's loader, as `electron-forge package` and `make` call it. */
async function loadForgeConfig() {
  const { default: load } = await import(pathToFileURL(FORGE_LOADER).href);
  return load(REPO);
}

let ConfigPromise = null;
function forgeConfig() {
  ConfigPromise ??= loadForgeConfig();
  return ConfigPromise;
}

/**
 * The signing part of the config under a given environment.
 *
 * Run in a child process: the config reads the environment when it is
 * evaluated, and jiti caches the evaluated module for the life of the process.
 */
const SIGNING_PROBE = `
const { pathToFileURL } = require('node:url');
import(pathToFileURL(process.env.FORGE_LOADER).href)
  .then(({ default: load }) => load(process.env.FORGE_REPO))
  .then((config) => {
    const { osxSign, osxNotarize } = config.packagerConfig;
    process.stdout.write(JSON.stringify({ osxSign: osxSign ?? null, osxNotarize: osxNotarize ?? null }));
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
`;

function signingConfig(Env) {
  const Clean = { ...process.env };
  for (const Name of SIGNING_ENV) delete Clean[Name];
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['-e', SIGNING_PROBE],
      {
        cwd: REPO,
        env: { ...Clean, FORGE_LOADER, FORGE_REPO: REPO, ...Env },
        timeout: 60000,
      },
      (Err, Stdout, Stderr) => {
        if (Err) return reject(new Error(`${Err.message}\n${Stderr}`));
        resolve(JSON.parse(Stdout));
      }
    );
  });
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function touch(file, contents = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

/** Run `fn` with console.log captured, returning what it logged. */
async function captureLog(fn) {
  const Lines = [];
  const Original = console.log;
  console.log = (...Args) => Lines.push(Args.join(' '));
  try {
    await fn();
  } finally {
    console.log = Original;
  }
  return Lines;
}

// ===========================================================================
// The resolved config
// ===========================================================================

test('Forge loads forge.config.ts and resolves its makers', async () => {
  const Config = await forgeConfig();
  assert.deepEqual(JSON.parse(JSON.stringify(Config.makers)), [
    {
      name: '@electron-forge/maker-squirrel',
      platforms: ['win32'],
      config: {
        iconUrl: AppIcon.url,
        setupIcon: AppIcon.ico,
      },
    },
    { name: '@electron-forge/maker-zip', platforms: ['darwin'], config: {} },
    { name: '@electron-forge/maker-zip', platforms: ['linux'], config: {} },
    {
      name: '@electron-forge/maker-deb',
      platforms: ['linux'],
      config: {
        options: { bin: 'showtrak-client', icon: AppIcon.png, scripts: { postrm: AFTER_REMOVE } },
      },
    },
    {
      name: '@electron-forge/maker-rpm',
      platforms: ['linux'],
      config: {
        options: { bin: 'showtrak-client', icon: AppIcon.png, scripts: { postun: AFTER_REMOVE } },
      },
    },
  ]);
  assert.deepEqual(Config.publishers, []);
  // node-pty ships as installed (a prebuilt N-API binary, or the one npm ci
  // built on Linux); nothing else is a native module that needs rebuilding.
  assert.deepEqual(JSON.parse(JSON.stringify(Config.rebuildConfig)), {
    ignoreModules: ['node-pty'],
  });
});

test('the plugins load, and the fuses are the ones this app ships with', async () => {
  const Config = await forgeConfig();
  const { FuseV1Options, FuseVersion } = await import('@electron/fuses');

  const [Natives, Fuses, ...Rest] = Config.plugins;
  assert.deepEqual(Rest, []);
  assert.deepEqual(JSON.parse(JSON.stringify(Natives)), {
    name: '@electron-forge/plugin-auto-unpack-natives',
    config: {},
  });

  assert.equal(Fuses.constructor.name, 'FusesPlugin');
  assert.equal(Fuses.config.version, FuseVersion.V1);
  assert.equal(Fuses.config[FuseV1Options.RunAsNode], false);
  assert.equal(Fuses.config[FuseV1Options.EnableCookieEncryption], true);
  assert.equal(Fuses.config[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false);
  assert.equal(Fuses.config[FuseV1Options.EnableNodeCliInspectArguments], false);
  assert.equal(Fuses.config[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true);
  assert.equal(Fuses.config[FuseV1Options.OnlyLoadAppFromAsar], true);
});

test('the packager options survive the load, including the plugin rewrite of asar', async () => {
  const Config = await forgeConfig();
  const Packager = Config.packagerConfig;

  // `asar: true` in the file; auto-unpack-natives' resolveForgeConfig hook turns
  // it into an unpack glob for native modules. Seeing it proves the plugin ran.
  assert.match(Packager.asar.unpack, /\*\.node\}$/);
  // ...and node-pty is unpacked whole: it starts programs from its own folder.
  assert.match(Packager.asar.unpack, /\*\*\/node_modules\/node-pty\/\*\*/);
  assert.equal(Packager.derefSymlinks, true);
  assert.equal(Packager.executableName, 'showtrak-client');
  assert.equal(Packager.icon, AppIcon.base);
  assert.equal(Packager.extendInfo.LSUIElement, 1);
  assert.match(Packager.extendInfo.NSLocalNetworkUsageDescription, /local network access/);
  for (const Of of ['DesktopFolder', 'DocumentsFolder', 'DownloadsFolder', 'RemovableVolumes']) {
    assert.match(Packager.extendInfo[`NS${Of}UsageDescription`], /files on this Mac/);
  }
  assert.equal(Packager.osxSign, undefined, 'an unsigned build signs nothing');
  assert.equal(Packager.osxNotarize, undefined);

  assert.deepEqual(Object.keys(Config.hooks).sort(), [
    'packageAfterCopy',
    'packageAfterExtract',
    'postPackage',
  ]);
  for (const Hook of Object.values(Config.hooks)) assert.equal(typeof Hook, 'function');
});

test('the ignore list keeps the runtime and drops sources, tooling and tests', async () => {
  const { ignore } = (await forgeConfig()).packagerConfig;
  const Ignored = (File) => ignore.some((Pattern) => Pattern.test(File));

  for (const File of [
    '/package.json',
    '/dist/main.js',
    '/dist/UI/index.html',
    '/node_modules/socket.io-client/package.json',
    '/node_modules/@showtrak/protocol/package.json',
    '/node_modules/@showtrak/protocol/dist/runtime/index.js',
  ]) {
    assert.equal(Ignored(File), false, `${File} is needed at run time`);
  }
  for (const File of [
    '/src/main.ts',
    '/shared/src/index.d.ts',
    '/node_modules/@showtrak/protocol/src/index.d.ts',
    '/node_modules/@showtrak/protocol/tsconfig.json',
    '/scripts/build-renderer.js',
    '/build/entitlements.mac.plist',
    '/test/forge-config.test.js',
    '/native/remote-desktop/Cargo.toml',
    '/native/remote-desktop/target/release/showtrak-desktop',
    '/dist-test/UI/js/app/main.js',
    '/coverage/lcov.info',
    '/out',
    '/out/make/zip/darwin/arm64/ShowTrak Client.zip',
    '/eslint.config.ts',
    '/forge.config.ts',
    '/tsconfig.json',
    '/tsconfig.tooling.json',
    '/tsconfig.renderer.json',
    '/tsconfig.renderer.test.json',
    '/README.md',
    '/DEVELOPMENT.md',
    '/package-lock.json',
    '/dist/main.js.map',
  ]) {
    assert.equal(Ignored(File), true, `${File} must not ship`);
  }
});

test('signing and notarizing follow the environment', async () => {
  const Identity = 'Developer ID Application: Test (TEAM123456)';
  const Entitlements = path.join(REPO, 'build', 'entitlements.mac.plist');
  const ApiKey = {
    APPLE_API_KEY_PATH: '/tmp/AuthKey.p8',
    APPLE_API_KEY_ID: 'KEY123',
    APPLE_API_ISSUER_ID: 'issuer-uuid',
  };
  const ExpectedSign = {
    identity: Identity,
    hardenedRuntime: true,
    entitlements: Entitlements,
    entitlementsInherit: Entitlements,
    gatekeeperAssess: false,
    strictVerify: true,
  };

  const [Unsigned, Signed, Full, Partial, NotarizeOnly] = await Promise.all([
    signingConfig({}),
    signingConfig({ APPLE_SIGN_IDENTITY: Identity }),
    signingConfig({
      APPLE_SIGN_IDENTITY: Identity,
      APPLE_KEYCHAIN_PATH: '/tmp/signing.keychain-db',
      ...ApiKey,
    }),
    signingConfig({
      APPLE_SIGN_IDENTITY: Identity,
      APPLE_API_KEY_PATH: ApiKey.APPLE_API_KEY_PATH,
      APPLE_API_KEY_ID: ApiKey.APPLE_API_KEY_ID,
    }),
    signingConfig(ApiKey),
  ]);

  assert.deepEqual(Unsigned, { osxSign: null, osxNotarize: null });
  assert.deepEqual(Signed, { osxSign: ExpectedSign, osxNotarize: null });
  assert.deepEqual(Full, {
    osxSign: {
      identity: Identity,
      keychain: '/tmp/signing.keychain-db',
      hardenedRuntime: true,
      entitlements: Entitlements,
      entitlementsInherit: Entitlements,
      gatekeeperAssess: false,
      strictVerify: true,
    },
    osxNotarize: {
      tool: 'notarytool',
      appleApiKey: '/tmp/AuthKey.p8',
      appleApiKeyId: 'KEY123',
      appleApiIssuer: 'issuer-uuid',
    },
  });
  assert.deepEqual(Partial, Signed, 'notarizing needs all three API key values');
  assert.deepEqual(NotarizeOnly, Unsigned, 'an unsigned app is never notarized');
});

// ===========================================================================
// packageAfterExtract: trims Chromium's locale packs from the extracted Electron
// ===========================================================================

test('packageAfterExtract trims the locale packs, keeping English', async () => {
  const Config = await forgeConfig();
  const Build = tempDir('showtrak-forge-extract-');
  for (const Pak of ['en-US.pak', 'en-GB.pak', 'de.pak', 'fr.pak', 'ja.pak']) {
    touch(path.join(Build, 'locales', Pak));
  }
  const Resources = path.join(
    Build,
    'Electron.app',
    'Contents',
    'Frameworks',
    'Electron Framework.framework',
    'Versions',
    'A',
    'Resources'
  );
  for (const Lproj of ['en.lproj', 'en_GB.lproj', 'de.lproj']) {
    touch(path.join(Resources, Lproj, 'locale.pak'));
  }

  const Logged = await captureLog(() =>
    Config.hooks.packageAfterExtract(Config, Build, '45.0.0', 'darwin', 'arm64')
  );

  assert.deepEqual(fs.readdirSync(path.join(Build, 'locales')).sort(), ['en-GB.pak', 'en-US.pak']);
  assert.deepEqual(fs.readdirSync(Resources).sort(), ['en.lproj', 'en_GB.lproj']);
  assert.deepEqual(Logged, ['[forge] Removed 4 unused Chromium locale pack(s)']);
});

test('packageAfterExtract gives the macOS program an ID of its own', async () => {
  const Config = await forgeConfig();
  const Build = tempDir('showtrak-forge-extract-id-');
  // A Mach-O program: its header, then the one load command that holds the ID.
  const Program = Buffer.alloc(56);
  Program.writeUInt32LE(0xfeedfacf, 0);
  Program.writeUInt32LE(1, 16);
  Program.writeUInt32LE(0x1b, 32);
  Program.writeUInt32LE(24, 36);
  const File = path.join(Build, 'Electron.app', 'Contents', 'MacOS', 'Electron');
  touch(File, Program);
  await captureLog(() =>
    Config.hooks.packageAfterExtract(Config, Build, '45.0.0', 'darwin', 'arm64')
  );
  const Changed = fs.readFileSync(File);
  assert.notDeepEqual(Changed.subarray(40), Program.subarray(40));
  assert.deepEqual(Changed.subarray(0, 40), Program.subarray(0, 40));
});

test('packageAfterExtract fails the build rather than ship Electron without en-US', async () => {
  const { hooks } = await forgeConfig();
  const Build = tempDir('showtrak-forge-extract-bad-');
  touch(path.join(Build, 'locales', 'de.pak'));

  await assert.rejects(
    captureLog(() => hooks.packageAfterExtract(null, Build, '45.0.0', 'linux', 'x64')),
    /has no en-US\.pak/
  );
});

// ===========================================================================
// packageAfterCopy: the staged app must carry @showtrak/protocol as real files
// ===========================================================================

function stageProtocol(Build, { packageJson = true, runtime = true } = {}) {
  const Pkg = path.join(Build, 'node_modules', '@showtrak', 'protocol');
  fs.mkdirSync(Pkg, { recursive: true });
  if (packageJson) touch(path.join(Pkg, 'package.json'), '{"name":"@showtrak/protocol"}');
  if (runtime) touch(path.join(Pkg, 'dist', 'runtime', 'index.js'), 'module.exports = {};');
  return Pkg;
}

// node-pty as it sits in a staged app: binaries for the platform being
// packaged and one other, plus sources that must not ship.
function stageNodePty(Build, Platform, Arch) {
  const Pty = path.join(Build, 'node_modules', 'node-pty');
  touch(path.join(Pty, 'package.json'), '{"name":"node-pty"}');
  touch(path.join(Pty, 'lib', 'index.js'), 'module.exports = {};');
  touch(path.join(Pty, 'src', 'unix', 'pty.cc'), '');
  const Binary = Platform === 'win32' ? 'conpty.node' : 'pty.node';
  touch(path.join(Pty, 'prebuilds', `${Platform}-${Arch}`, Binary), '');
  if (Platform !== 'win32')
    touch(path.join(Pty, 'prebuilds', `${Platform}-${Arch}`, 'spawn-helper'), '');
  touch(path.join(Pty, 'prebuilds', 'darwin-arm64', 'pty.node'), '');
  touch(path.join(Pty, 'prebuilds', 'darwin-arm64', 'spawn-helper'), '');
  return Pty;
}

// Remote Desktop's program, taken from a folder of ready-made ones rather than
// built (test/build-native.test.js has the detail). Only the first bytes are real.
const { fakeProgram } = require('./helpers/fake-program');
const PREBUILT = tempDir('showtrak-forge-native-');
process.env.SHOWTRAK_NATIVE_PREBUILT = PREBUILT;
for (const Name of ['showtrak-desktop.exe', 'showtrak-reader.exe']) {
  touch(path.join(PREBUILT, 'win32-x64', Name), fakeProgram('win32-x64'));
}

/** A staged app: the folder that becomes the archive, in the resources folder. */
function stagedApp(Prefix) {
  const Build = path.join(tempDir(Prefix), 'resources', 'app');
  fs.mkdirSync(Build, { recursive: true });
  return Build;
}

test('packageAfterCopy aborts when node-pty has no binary for the platform', async () => {
  const { hooks } = await forgeConfig();
  const Build = tempDir('showtrak-forge-copy-nopty-');
  stageProtocol(Build);
  stageNodePty(Build, 'darwin', 'arm64');
  await assert.rejects(
    hooks.packageAfterCopy(null, Build, '45.0.0', 'linux', 'x64'),
    /Packaging aborted: node-pty has no pty\.node for linux-x64/
  );
});

test('packageAfterCopy accepts a staged app with the protocol package as real files', async () => {
  const { hooks } = await forgeConfig();
  const Build = stagedApp('showtrak-forge-copy-ok-');
  stageProtocol(Build);
  stageNodePty(Build, 'win32', 'x64');

  await hooks.packageAfterCopy(null, Build, '45.0.0', 'win32', 'x64');
  // Trimmed to what the platform runs (test/stage-node-pty.test.js has the detail).
  const Pty = path.join(Build, 'node_modules', 'node-pty');
  assert.ok(fs.existsSync(path.join(Pty, 'prebuilds', 'win32-x64', 'conpty.node')));
  assert.equal(fs.existsSync(path.join(Pty, 'prebuilds', 'darwin-arm64')), false);
  assert.equal(fs.existsSync(path.join(Pty, 'src')), false);
  // Beside the app, where it can be started; in the app it would be in the archive.
  assert.ok(fs.existsSync(path.join(Build, '..', 'showtrak-desktop.exe')));
  assert.ok(fs.existsSync(path.join(Build, '..', 'showtrak-reader.exe')));
  assert.equal(fs.existsSync(path.join(Build, 'showtrak-desktop.exe')), false);
});

test('packageAfterCopy aborts when there is no Remote Desktop program for the platform', async () => {
  const { hooks } = await forgeConfig();
  const Build = stagedApp('showtrak-forge-copy-nonative-');
  stageProtocol(Build);
  stageNodePty(Build, 'linux', 'x64');
  await assert.rejects(
    hooks.packageAfterCopy(null, Build, '45.0.0', 'linux', 'x64'),
    /Packaging aborted: there is no showtrak-desktop for linux-x64/
  );
});

test('packageAfterCopy aborts when the protocol package is missing', async () => {
  const { hooks } = await forgeConfig();
  const Build = tempDir('showtrak-forge-copy-missing-');

  await assert.rejects(
    hooks.packageAfterCopy(null, Build, '45.0.0', 'win32', 'x64'),
    /Packaging aborted: .* is missing\. The @showtrak\/protocol dependency must be dereferenced/
  );
});

test('packageAfterCopy aborts when the protocol package is a link, not a directory', async () => {
  // The 3.16.1 failure: a link survived into the staged tree. lstat sees the
  // link itself, even though following it would find a perfectly good package.
  const { hooks } = await forgeConfig();
  const Real = tempDir('showtrak-forge-copy-real-');
  stageProtocol(Real);
  const Build = tempDir('showtrak-forge-copy-link-');
  fs.mkdirSync(path.join(Build, 'node_modules', '@showtrak'), { recursive: true });
  fs.symlinkSync(
    path.join(Real, 'node_modules', '@showtrak', 'protocol'),
    path.join(Build, 'node_modules', '@showtrak', 'protocol'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  await assert.rejects(
    hooks.packageAfterCopy(null, Build, '45.0.0', 'win32', 'x64'),
    /is a link, not a real directory/
  );
});

test('packageAfterCopy aborts when the package lacks what Node needs to resolve it', async () => {
  const { hooks } = await forgeConfig();
  for (const [Label, Options, Missing] of [
    ['no package.json', { packageJson: false }, /package\.json is missing from the staged app/],
    ['no compiled runtime', { runtime: false }, /index\.js is missing from the staged app/],
  ]) {
    const Build = tempDir('showtrak-forge-copy-partial-');
    stageProtocol(Build, Options);
    await assert.rejects(
      hooks.packageAfterCopy(null, Build, '45.0.0', 'linux', 'x64'),
      Missing,
      Label
    );
  }
});

// ===========================================================================
// Removing the Linux packages
// ===========================================================================

test(
  'removing a Linux package takes the administrator helper rules for it, and an update takes none',
  { skip: process.platform === 'win32' ? 'runs a real /bin/sh script' : false },
  async () => {
    const { SudoersRule, HelperCommandFor } = require('../dist/Modules/Elevation/launcher');
    const ruleFor = (Uid, ExecPath) =>
      SudoersRule(
        Uid,
        HelperCommandFor({
          Platform: 'linux',
          ExecPath,
          AppPath: null,
          RendezvousFile: null,
          Exists: () => true,
        })
      );
    // The script itself, on a folder made for the test instead of sudo's.
    const Script = fs.readFileSync(AFTER_REMOVE, 'utf8');
    assert.equal(Script.split('/etc/sudoers.d/').length, 2, 'one place names the folder');

    const leftAfter = (...Args) => {
      const Folder = tempDir('forge-after-remove-');
      const Installed = '/usr/lib/showtrak-client/showtrak-client';
      touch(path.join(Folder, 'showtrak-client-helper-1000'), ruleFor(1000, Installed));
      touch(path.join(Folder, 'showtrak-client-helper-1001'), ruleFor(1001, Installed));
      // The .zip, unpacked somewhere of its own.
      touch(
        path.join(Folder, 'showtrak-client-helper-1002'),
        ruleFor(1002, '/opt/ShowTrak Client/showtrak-client')
      );
      touch(path.join(Folder, 'another-program'), ruleFor(1000, Installed));
      const File = path.join(tempDir('forge-after-remove-script-'), 'after-remove.sh');
      fs.writeFileSync(File, Script.replace('/etc/sudoers.d/', `${Folder}/`));
      return new Promise((resolve, reject) => {
        execFile('/bin/sh', [File, ...Args], (Err) =>
          Err ? reject(Err) : resolve(fs.readdirSync(Folder).sort())
        );
      });
    };

    const EVERYTHING = [
      'another-program',
      'showtrak-client-helper-1000',
      'showtrak-client-helper-1001',
      'showtrak-client-helper-1002',
    ];
    const REMOVED = ['another-program', 'showtrak-client-helper-1002'];
    // dpkg says what it is doing; rpm how many versions of the package are left.
    for (const Args of [['remove'], ['purge'], ['0']]) {
      assert.deepEqual(await leftAfter(...Args), REMOVED, Args[0]);
    }
    for (const Args of [['upgrade', '3.33.0'], ['failed-upgrade'], ['1'], []]) {
      assert.deepEqual(await leftAfter(...Args), EVERYTHING, Args[0]);
    }
  }
);

test('macOS shows the app under its own name, not that of its executable', async (t) => {
  const { packagerConfig } = await forgeConfig();
  assert.ok(Array.isArray(packagerConfig.extraResource), 'without a list the hook never runs');
  const [Hook] = packagerConfig.afterCopyExtraResources;
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-forge-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const Plist = path.join(Dir, 'ShowTrak Client.app', 'Contents', 'Info.plist');
  fs.mkdirSync(path.dirname(Plist), { recursive: true });
  const names = (Display) =>
    `<dict>\n<key>CFBundleDisplayName</key>\n<string>${Display}</string>\n` +
    '<key>CFBundleExecutable</key>\n<string>showtrak-client</string>\n' +
    '<key>CFBundleName</key>\n<string>ShowTrak Client</string>\n</dict>';
  fs.writeFileSync(Plist, names('showtrak-client'));
  await Hook({ buildPath: Dir, platform: 'linux' });
  assert.equal(fs.readFileSync(Plist, 'utf8'), names('showtrak-client'));
  await Hook({ buildPath: Dir, platform: 'darwin' });
  assert.equal(fs.readFileSync(Plist, 'utf8'), names('ShowTrak Client'));
  fs.writeFileSync(Plist, '<dict></dict>');
  await assert.rejects(Hook({ buildPath: Dir, platform: 'darwin' }), /does not name the app/);
});

// ===========================================================================
// postPackage: what must be next to the archive really is
// ===========================================================================

test('postPackage refuses a finished app without node-pty next to its archive', async () => {
  const { hooks } = await forgeConfig();
  const Output = tempDir('showtrak-forge-packaged-');
  touch(path.join(Output, 'resources', 'app.asar'));
  const Packaged = { platform: 'linux', arch: 'x64', outputPaths: [Output] };
  await assert.rejects(hooks.postPackage(null, Packaged), /Packaging aborted: .*node-pty/);
  const Pty = path.join(Output, 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty');
  touch(path.join(Pty, 'package.json'));
  touch(path.join(Pty, 'build', 'Release', 'pty.node'));
  await hooks.postPackage(null, Packaged);
});
