// Gets node-pty (the Live Terminal's pseudo-terminal) ready to use after an
// install. Run from this package's own `postinstall`, because npm does not run
// a dependency's install scripts unless they have been approved, and nothing
// about this app's build should depend on that.
//
// Two things, both of which node-pty's own install script would otherwise do
// or leave undone:
//
//   1. macOS: the prebuilt `spawn-helper` is published without its executable
//      bit, and every shell then fails to start with `posix_spawnp failed`.
//   2. Linux (and anything else without a prebuilt binary): build it from
//      source with the node-gyp that ships inside npm. It is an N-API addon, so
//      one build serves both Node (tests) and Electron (the app).
//
// A failed build is a warning, not an error: the client runs without it and
// reports that it has no terminal. A release must not ship that way, which is
// what the packaging check in scripts/stage-node-pty.js is for.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { findBinary, makeHelpersExecutable } = require('./stage-node-pty');

function packageDirectory() {
  return path.join(__dirname, '..', 'node_modules', 'node-pty');
}

function buildFromSource(Directory) {
  const NodeGyp = process.env.npm_config_node_gyp;
  const [Command, Args] =
    NodeGyp && fs.existsSync(NodeGyp)
      ? [process.execPath, [NodeGyp, 'rebuild']]
      : [process.platform === 'win32' ? 'npx.cmd' : 'npx', ['--yes', 'node-gyp', 'rebuild']];
  const Result = spawnSync(Command, Args, { cwd: Directory, stdio: 'inherit' });
  return Result.status === 0;
}

function main() {
  const Directory = packageDirectory();
  if (!fs.existsSync(path.join(Directory, 'package.json'))) {
    console.log('[node-pty] Not installed; nothing to prepare');
    return;
  }
  if (!findBinary(Directory, process.platform, process.arch)) {
    console.log(
      `[node-pty] No prebuilt binary for ${process.platform}-${process.arch}; building from source`
    );
    if (!buildFromSource(Directory) || !findBinary(Directory, process.platform, process.arch)) {
      console.warn(
        '[node-pty] Build failed. The client will run without the Live Terminal. ' +
          'Building it needs Python 3, make and a C++ compiler.'
      );
      return;
    }
  }
  const Fixed = makeHelpersExecutable(Directory);
  console.log(
    `[node-pty] Ready for ${process.platform}-${process.arch}` +
      (Fixed ? ` (made ${Fixed} helper(s) executable)` : '')
  );
}

if (require.main === module) main();

module.exports = { main };
