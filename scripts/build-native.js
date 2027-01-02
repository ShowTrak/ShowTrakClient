// The native program of Remote Desktop, `showtrak-desktop`, and for Windows the one
// that reads what the monitors want to know, `showtrak-reader` (both in
// native/remote-desktop, written in Rust): builds them, and puts them into the
// packaged app.
//
//   node scripts/build-native.js [platform] [arch]   build them into prebuilt/
//
// Only packaging needs it, so nobody has to have Rust for `npm ci`, `npm run
// build` or `npm test`. Packaging (forge.config.ts, packageAfterCopy) builds it
// with cargo when there is one that can build for the platform being packaged, and
// otherwise takes what is in native/remote-desktop/prebuilt/<platform>-<arch>/.
//
// They go beside the archive, into the app's resources folder, because they are
// started as programs. On macOS they are signed there with the rest of the app.
//
// And then they are proved to be there, for this platform and this processor: a
// client shipped without them would start, and only much later turn out to be
// unable to show its screen or take control of it.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CRATE = path.join(__dirname, '..', 'native', 'remote-desktop');
/** Another folder to take the binaries from, instead of building. For CI and the tests. */
const PREBUILT_VARIABLE = 'SHOWTRAK_NATIVE_PREBUILT';
const VERSION_NOTE = 'showtrak-desktop.json';

const TARGETS = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
};

/** The programs an app for this platform has. The first is the one everybody has. */
function programNames(Platform) {
  return Platform === 'win32'
    ? ['showtrak-desktop.exe', 'showtrak-reader.exe']
    : ['showtrak-desktop'];
}

/** What a program file is for, as `platform-arch`, from its first bytes. Null when it is none. */
function identify(File) {
  const Handle = fs.openSync(File, 'r');
  const Head = Buffer.alloc(4096);
  try {
    fs.readSync(Handle, Head, 0, Head.length, 0);
  } finally {
    fs.closeSync(Handle);
  }
  if (Head.toString('latin1', 0, 4) === '\x7fELF') {
    return { 0x3e: 'linux-x64', 0xb7: 'linux-arm64' }[Head.readUInt16LE(18)] ?? null;
  }
  if (Head.readUInt32LE(0) === 0xfeedfacf) {
    return { 0x01000007: 'darwin-x64', 0x0100000c: 'darwin-arm64' }[Head.readUInt32LE(4)] ?? null;
  }
  if (Head.toString('latin1', 0, 2) === 'MZ') {
    const At = Head.readUInt32LE(0x3c);
    if (At > Head.length - 6 || Head.toString('latin1', At, At + 4) !== 'PE\0\0') return null;
    return { 0x8664: 'win32-x64', 0xaa64: 'win32-arm64' }[Head.readUInt16LE(At + 4)] ?? null;
  }
  return null;
}

/** cargo, from the PATH or from where rustup puts it. Null when there is none. */
function findCargo() {
  const Name = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
  const Home = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
  for (const Candidate of ['cargo', path.join(Home, 'bin', Name)]) {
    if (spawnSync(Candidate, ['--version'], { stdio: 'ignore' }).status === 0) return Candidate;
  }
  return null;
}

/** Whether cargo here can be expected to build for it. macOS builds for both its processors. */
function canBuildFor(Platform, Arch) {
  if (Platform !== process.platform || !TARGETS[`${Platform}-${Arch}`]) return false;
  return Arch === process.arch || Platform === 'darwin';
}

/** Build them, and return the folder they are in. */
function buildWithCargo(Cargo, Platform, Arch) {
  const Target = TARGETS[`${Platform}-${Arch}`];
  const Result = spawnSync(Cargo, ['build', '--release', '--locked', '--target', Target], {
    cwd: CRATE,
    stdio: 'inherit',
    // Next to the crate whatever the machine's own setting is, so it is found below.
    env: { ...process.env, CARGO_TARGET_DIR: path.join(CRATE, 'target') },
  });
  if (Result.status !== 0) {
    throw new Error(
      `Building the native programs for ${Platform}-${Arch} failed. ` +
        `If the target is missing: rustup target add ${Target}`
    );
  }
  return path.join(CRATE, 'target', Target, 'release');
}

/** The folder with the programs for a platform, built or prebuilt. Throws when there is neither. */
function obtainPrograms(Platform, Arch) {
  const Override = process.env[PREBUILT_VARIABLE];
  if (!Override && canBuildFor(Platform, Arch)) {
    const Cargo = findCargo();
    if (Cargo) return buildWithCargo(Cargo, Platform, Arch);
  }
  const Prebuilt = path.join(Override || path.join(CRATE, 'prebuilt'), `${Platform}-${Arch}`);
  for (const Name of programNames(Platform)) {
    const File = path.join(Prebuilt, Name);
    if (fs.existsSync(File)) continue;
    throw new Error(
      `Packaging aborted: there is no ${path.parse(Name).name} for ${Platform}-${Arch}. ` +
        `Install Rust (https://rustup.rs) to build it, or put the binary at ${File}; ` +
        'the client would otherwise ship without Remote Desktop.'
    );
  }
  return Prebuilt;
}

/**
 * What the app compares an installed desktop service with (src/Modules/
 * RemoteDesktop/service-record.ts). One with another first number is not used until
 * it has been updated, so raise that when the two no longer understand each other.
 */
function versionNote() {
  const Manifest = fs.readFileSync(path.join(CRATE, 'Cargo.toml'), 'utf8');
  const Version = /^version\s*=\s*"(\d+\.[^"]+)"/m.exec(Manifest);
  if (!Version) throw new Error('native/remote-desktop/Cargo.toml has no version');
  return { version: Version[1] };
}

/** Put the programs into `Directory`, and fail unless the right ones are really there. */
function placePrograms(Source, Directory, Platform, Arch) {
  fs.mkdirSync(Directory, { recursive: true });
  const Files = programNames(Platform).map((Name) => {
    const From = path.join(Source, Name);
    const File = path.join(Directory, Name);
    if (path.resolve(From) !== path.resolve(File)) fs.copyFileSync(From, File);
    fs.chmodSync(File, 0o755);
    const Found = identify(File);
    if (Found !== `${Platform}-${Arch}`) {
      throw new Error(
        `Packaging aborted: ${From} is ${Found ? `for ${Found}` : 'not a program'}, not for ${Platform}-${Arch}.`
      );
    }
    // Built for a macOS too old to have all it uses: it would look for the rest beside
    // itself, where nothing is, and not start (native/remote-desktop/.cargo/config.toml).
    if (Platform === 'darwin' && fs.readFileSync(File).includes('@rpath/')) {
      throw new Error(
        `Packaging aborted: ${From} needs a library that is not part of macOS, so it would not start.`
      );
    }
    return File;
  });
  fs.writeFileSync(path.join(Directory, VERSION_NOTE), `${JSON.stringify(versionNote())}\n`);
  return Files;
}

/** Packaging: build or fetch the programs, and put them in the app's resources folder. */
function stageNative(ResourcesPath, Platform, Arch) {
  return placePrograms(obtainPrograms(Platform, Arch), ResourcesPath, Platform, Arch);
}

module.exports = { identify, obtainPrograms, placePrograms, stageNative, versionNote };

if (require.main === module) {
  const [Platform = process.platform, Arch = process.arch] = process.argv.slice(2);
  try {
    const Directory = path.join(CRATE, 'prebuilt', `${Platform}-${Arch}`);
    const Files = placePrograms(obtainPrograms(Platform, Arch), Directory, Platform, Arch);
    console.log(Files.join('\n'));
  } catch (Err) {
    console.error(Err.message);
    process.exit(1);
  }
}
