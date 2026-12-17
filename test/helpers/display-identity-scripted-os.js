const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('../test-helpers');
const { createFakePowerShell } = require('./fake-powershell');

// src/Modules/DisplayMonitor/identity.ts with a scripted OS underneath it, for
// the display-identity-resolvers*.test.js files: the platform, the files and
// folders under /sys, the commands it runs (system_profiler, powershell.exe)
// and the shared WMI PowerShell host all answer as the test says, and every
// command and host run is recorded.

const IDENTITY_PATH = path.join(
  __dirname,
  '..',
  '..',
  'dist',
  'Modules',
  'DisplayMonitor',
  'identity.js'
);

/** Load identity.ts with a scripted OS underneath it. */
function load({
  platform = 'darwin',
  files = {},
  dirs = {},
  command = () => null,
  host = null,
} = {}) {
  const commands = [];
  const hostRuns = [];

  // The Windows lookup runs in the shared WMI PowerShell host. `host` scripts its
  // answer; without one the host reports itself unavailable, which is the path
  // that falls back to the one-shot spawn - recorded in `commands` like any
  // other command, and answered by `command('powershell.exe', args)`.
  const { PowerShell } = createFakePowerShell({
    host: host
      ? (script, { options }) => {
          hostRuns.push({ script, timeoutMs: options.TimeoutMs });
          return host(script);
        }
      : (script, { options }) => {
          hostRuns.push({ script, timeoutMs: options.TimeoutMs });
          return null;
        },
    oneShot: (script, args) => {
      commands.push({
        cmd: 'powershell.exe',
        args,
        options: { timeout: 10000, windowsHide: true },
      });
      const Result = command('powershell.exe', args);
      return Result === undefined ? null : Result;
    },
  });

  const Mod = loadWithMocks(IDENTITY_PATH, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../PowerShell': PowerShell,
    'node:os': { platform: () => platform },
    'node:fs': {
      readdirSync: (dir) => {
        if (!(dir in dirs)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return dirs[dir];
      },
      readFileSync: (file, encoding) => {
        if (!(file in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        const Value = files[file];
        if (typeof Value === 'function') return Value();
        return encoding ? String(Value) : Buffer.isBuffer(Value) ? Value : Buffer.from(Value);
      },
    },
    'node:child_process': {
      execFile: (cmd, args, options, cb) => {
        commands.push({ cmd, args, options });
        const Result = command(cmd, args);
        if (Result instanceof Error) return cb(Result, '');
        if (Result === null || Result === undefined) return cb(new Error('ENOENT'), '');
        cb(null, Result);
      },
    },
  });

  return { Mod, commands, hostRuns };
}

module.exports = { load };
