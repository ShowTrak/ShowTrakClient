// What the packaged app carries of node-pty, the Live Terminal's native module.
// Called from forge.config.ts (packageAfterCopy) on the staged app, before it
// is sealed into the asar.
//
// node-pty is published with everything for every platform: sources, debug
// symbols, and Windows binaries that alone come to ~58 MB. This keeps what the
// platform being packaged needs to run, and then proves that is really there:
// a client shipped without its binary would start, and simply never offer a
// terminal, which nobody would notice until they needed one.
const fs = require('node:fs');
const path = require('node:path');

// Where node-pty looks for its binaries, in its own order (lib/utils.js).
function binaryDirectories(Directory, Platform, Arch) {
  return [
    path.join(Directory, 'build', 'Release'),
    path.join(Directory, 'prebuilds', `${Platform}-${Arch}`),
  ];
}

// The binary node-pty loads first on each platform.
function binaryName(Platform) {
  return Platform === 'win32' ? 'conpty.node' : 'pty.node';
}

/** The folder holding this platform's binary, or null when there is none. */
function findBinary(Directory, Platform, Arch) {
  for (const Candidate of binaryDirectories(Directory, Platform, Arch)) {
    if (fs.existsSync(path.join(Candidate, binaryName(Platform)))) return Candidate;
  }
  return null;
}

/** Set the executable bit on every spawn-helper present. Returns how many needed it. */
function makeHelpersExecutable(Directory) {
  let Fixed = 0;
  const Roots = [path.join(Directory, 'build', 'Release')];
  const Prebuilds = path.join(Directory, 'prebuilds');
  if (fs.existsSync(Prebuilds)) {
    for (const Entry of fs.readdirSync(Prebuilds)) Roots.push(path.join(Prebuilds, Entry));
  }
  for (const Root of Roots) {
    const Helper = path.join(Root, 'spawn-helper');
    const Stat = fs.statSync(Helper, { throwIfNoEntry: false });
    if (!Stat || !Stat.isFile()) continue;
    if ((Stat.mode & 0o111) === 0o111) continue;
    fs.chmodSync(Helper, Stat.mode | 0o755);
    Fixed += 1;
  }
  return Fixed;
}

function remove(Target) {
  fs.rmSync(Target, { recursive: true, force: true });
}

// Files a running terminal needs from a folder of binaries.
function isRuntimeFile(Name) {
  return (
    Name.endsWith('.node') ||
    Name.endsWith('.exe') ||
    Name.endsWith('.dll') ||
    Name === 'spawn-helper'
  );
}

// Keep the binaries in a folder (and its `conpty` subfolder), drop the rest:
// debug symbols, object files, makefiles.
function keepRuntimeFiles(Folder) {
  for (const Entry of fs.readdirSync(Folder, { withFileTypes: true })) {
    const Full = path.join(Folder, Entry.name);
    if (Entry.isDirectory()) {
      if (Entry.name === 'conpty') keepRuntimeFiles(Full);
      else remove(Full);
    } else if (!isRuntimeFile(Entry.name)) {
      remove(Full);
    }
  }
}

/**
 * Trim the staged node-pty to what `Platform`-`Arch` runs, and fail if that
 * leaves no binary to load.
 */
function stageNodePty(BuildPath, Platform, Arch) {
  const Directory = path.join(BuildPath, 'node_modules', 'node-pty');
  if (!fs.lstatSync(Directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(
      `Packaging aborted: ${Directory} is missing. The Live Terminal needs node-pty in the app.`
    );
  }

  // Build inputs, typings and node-pty's own tests.
  // (`node-addon-api` here is makefiles a build from source leaves behind.)
  for (const Name of [
    'deps',
    'src',
    'third_party',
    'scripts',
    'typings',
    'binding.gyp',
    'node-addon-api',
  ]) {
    remove(path.join(Directory, Name));
  }
  const Lib = path.join(Directory, 'lib');
  if (fs.existsSync(Lib)) {
    for (const Name of fs.readdirSync(Lib)) {
      if (/\.test\.js$/.test(Name)) remove(path.join(Lib, Name));
    }
  }
  // Its one dependency is C++ headers, used only to compile it.
  remove(path.join(BuildPath, 'node_modules', 'node-addon-api'));

  // Other platforms' binaries.
  const Prebuilds = path.join(Directory, 'prebuilds');
  if (fs.existsSync(Prebuilds)) {
    for (const Name of fs.readdirSync(Prebuilds)) {
      if (Name !== `${Platform}-${Arch}`) remove(path.join(Prebuilds, Name));
    }
  }
  // A build from source leaves its working files next to the result.
  const Build = path.join(Directory, 'build');
  if (fs.existsSync(Build)) {
    for (const Name of fs.readdirSync(Build)) {
      if (Name !== 'Release') remove(path.join(Build, Name));
    }
  }
  for (const Folder of binaryDirectories(Directory, Platform, Arch)) {
    if (fs.existsSync(Folder)) keepRuntimeFiles(Folder);
  }

  const Found = findBinary(Directory, Platform, Arch);
  if (!Found) {
    throw new Error(
      `Packaging aborted: node-pty has no ${binaryName(Platform)} for ${Platform}-${Arch} in the staged app. ` +
        'Run `npm ci` on a machine that can build it (Python 3, make and a C++ compiler on Linux); ' +
        'the client would otherwise ship without the Live Terminal.'
    );
  }
  // macOS starts every shell through a helper program that sits next to the
  // binary. Linux forks directly and Windows has its own (kept above).
  if (Platform === 'darwin') {
    if (!fs.existsSync(path.join(Found, 'spawn-helper'))) {
      throw new Error(
        `Packaging aborted: ${path.join(Found, 'spawn-helper')} is missing from the staged app. ` +
          'node-pty cannot start a shell without it.'
      );
    }
    makeHelpersExecutable(Directory);
  }
  return Found;
}

/** Where the finished app has its resources: inside the bundle on macOS. */
function resourcesOf(OutputPath, Platform) {
  if (Platform !== 'darwin') return path.join(OutputPath, 'resources');
  const Bundle = fs.readdirSync(OutputPath).find((Name) => Name.endsWith('.app'));
  if (!Bundle) throw new Error(`Packaging aborted: there is no app in ${OutputPath}.`);
  return path.join(OutputPath, Bundle, 'Contents', 'Resources');
}

/**
 * Fail unless the finished app has node-pty next to its archive, whole. What was
 * staged can still end up inside the archive, where no program can be started:
 * the pattern in forge.config.ts (`asar.unpack`) misses a build folder with a dot
 * folder above it, and what is left is a terminal that never opens. Answers the
 * folder with the binaries.
 */
function checkPackagedNodePty(OutputPath, Platform, Arch) {
  const Resources = resourcesOf(OutputPath, Platform);
  const Directory = path.join(Resources, 'app.asar.unpacked', 'node_modules', 'node-pty');
  const Missing = (File) =>
    new Error(
      `Packaging aborted: ${File} is missing from the finished app, so no terminal would open. ` +
        'Is there a folder whose name starts with a dot above the build folder (TMPDIR)?'
    );
  // The app only looks here when this is here (src/Modules/Terminal/pty-loader.ts).
  const Manifest = path.join(Directory, 'package.json');
  if (!fs.existsSync(Manifest)) throw Missing(Manifest);
  const Found = findBinary(Directory, Platform, Arch);
  if (!Found) throw Missing(path.join(Directory, '**', binaryName(Platform)));
  if (Platform === 'darwin') {
    const Helper = path.join(Found, 'spawn-helper');
    const Stat = fs.statSync(Helper, { throwIfNoEntry: false });
    if (!Stat?.isFile()) throw Missing(Helper);
    if ((Stat.mode & 0o111) !== 0o111) {
      throw new Error(`Packaging aborted: ${Helper} cannot be run, so no terminal would open.`);
    }
  }
  return Found;
}

module.exports = { checkPackagedNodePty, findBinary, makeHelpersExecutable, stageNodePty };
