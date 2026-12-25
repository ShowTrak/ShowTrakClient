// Loads node-pty, the native module that gives a shell a pseudo-terminal.
//
// Loaded on first use and never at startup: it is the one native module this
// app has that can fail to load (a Linux build without it, an unsupported
// architecture), and a client that cannot offer a terminal must still be a
// client.
import fs from 'fs';
import path from 'path';

import { CreateLogger } from '../Logger';
import { ErrorMessage } from '../Utils';
import type { PtyLike } from './session';

const Logger = CreateLogger('Terminal');

/** The part of the node-pty module this app uses. */
export interface PtyModule {
  spawn(
    File: string,
    Args: string[],
    Options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
    }
  ): PtyLike & { pid: number };
}

export interface PtyLoad {
  Module: PtyModule | null;
  /** Why it did not load. */
  Error: string | null;
}

let cached: PtyLoad | null = null;

/**
 * Where node-pty really is on disk.
 *
 * In a packaged app the package is resolved inside app.asar, which is a file,
 * not a folder. node-pty starts programs of its own from its folder (a spawn
 * helper on macOS; a console host and a worker thread on Windows), and those
 * need real paths. The package is unpacked next to the archive at build time
 * (forge.config.ts); this is that folder. See PickRequireTarget for which of
 * the two is loaded.
 */
export function ResolvePackageDirectory(
  Resolved: string,
  Exists: (File: string) => boolean = fs.existsSync
): string {
  const Marker = `${path.sep}app.asar${path.sep}`;
  if (!Resolved.includes(Marker)) return Resolved;
  const Unpacked = Resolved.replace(Marker, `${path.sep}app.asar.unpacked${path.sep}`);
  return Exists(path.join(Unpacked, 'package.json')) ? Unpacked : Resolved;
}

/**
 * macOS and Linux: node-pty starts each shell through a small helper program.
 * The prebuilt one is published without its executable bit, and every spawn
 * then fails with `posix_spawnp failed`. The build sets the bit
 * (scripts/prepare-node-pty.js); this covers a copy that lost it since.
 */
export function EnsureHelperIsExecutable(Directory: string): void {
  if (process.platform === 'win32') return;
  const Candidates = [
    path.join(Directory, 'build', 'Release', 'spawn-helper'),
    path.join(Directory, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'),
  ];
  for (const Helper of Candidates) {
    try {
      const Mode = fs.statSync(Helper).mode;
      if ((Mode & 0o111) !== 0o111) fs.chmodSync(Helper, Mode | 0o755);
    } catch {
      // Not there, or not ours to change: the spawn will say so if it matters.
    }
  }
}

/**
 * Windows: when node-pty closes a terminal it asks which processes are attached
 * to the console by starting a copy of this program as plain Node
 * (child_process.fork). The packaged app has that ability switched off (the
 * RunAsNode fuse), so the fork would start a second ShowTrak Client instead.
 * Answer with the shell alone: closing the pseudo-console ends whatever else is
 * attached to it.
 */
export function AvoidForkOnWindows(Directory: string): void {
  if (process.platform !== 'win32') return;
  const Agent = require(path.join(Directory, 'lib', 'windowsPtyAgent.js')) as {
    WindowsPtyAgent?: {
      prototype: { _getConsoleProcessList?: (this: { _innerPid: number }) => Promise<number[]> };
    };
  };
  const Prototype = Agent.WindowsPtyAgent?.prototype;
  if (!Prototype || typeof Prototype._getConsoleProcessList !== 'function') {
    throw new Error('This version of node-pty is not one the Live Terminal knows how to close');
  }
  Prototype._getConsoleProcessList = function (this: WindowsShell) {
    return Promise.resolve(ProcessesToEnd(this));
  };
}

/** What AvoidForkOnWindows reads of node-pty's own record of a Windows terminal. */
interface WindowsShell {
  /** The process id of the shell. */
  _innerPid: number;
  /** Set once the shell has ended. */
  exitCode?: number;
}

/**
 * The processes node-pty is to end when a Windows terminal is closed: the
 * shell, while it runs. One that has already ended is not there to be ended,
 * and Windows may have given its process id to another program since, which
 * must not be ended in its place.
 */
export function ProcessesToEnd(Shell: WindowsShell): number[] {
  return Shell.exitCode === undefined ? [Shell._innerPid] : [];
}

/**
 * Windows: node-pty reads a terminal's output on a thread of its own, and only
 * stops that thread when it is told to end the terminal. A shell that ended by
 * itself, because somebody typed `exit`, was never told: every one left its
 * thread running, and some 9 MB held, for as long as this program did. So it is
 * told once the shell has gone.
 *
 * Told once only, whoever asks and however often. node-pty closes the
 * pseudo-console every time it is told while the shell runs, and closing one
 * twice ends this whole program on the spot (heap corruption, exit code
 * 0xC0000374). The administrator helper could do that, when the client went
 * away within a second of closing a terminal.
 *
 * Not everything is let go even so. By the time a shell's end is reported,
 * node-pty has forgotten its pseudo-console and can no longer close it: the
 * console host of such a terminal (conhost.exe) stays until this program ends
 * (node-pty 1.1.0, measured on Windows 11).
 */
export function LetGoWhenShellEnds<Terminal extends PtyLike>(Shell: Terminal): Terminal {
  let Told = false;
  const End = Shell.kill.bind(Shell);
  const EndOnce = (Signal?: string): void => {
    if (Told) return;
    End(Signal);
    // Only now: a call that threw (Windows takes no signals) ended nothing.
    Told = true;
  };
  Shell.kill = EndOnce;
  Shell.onExit(() => {
    try {
      EndOnce();
    } catch {
      // Nothing of it is left to let go of.
    }
  });
  return Shell;
}

/**
 * Which copy of the package to `require`: the one inside the archive
 * (`Resolved`) or the real folder beside it (`Unpacked`). They are the same
 * place when the app is not packaged.
 *
 * Windows takes the real folder: node-pty starts a worker thread from a script
 * of its own there, and that has to be a file on disk.
 *
 * macOS and Linux take it as resolved. node-pty works out where its spawn
 * helper is by rewriting `app.asar` to `app.asar.unpacked` in its own path; a
 * path that already says `.unpacked` gets rewritten too, to a folder that does
 * not exist, and every shell then fails with `posix_spawnp failed`. Electron
 * loads the native binary from the unpacked folder either way.
 */
export function PickRequireTarget(
  Platform: NodeJS.Platform,
  Resolved: string,
  Unpacked: string
): string {
  return Platform === 'win32' ? Unpacked : Resolved;
}

export function LoadPty(): PtyLoad {
  if (cached) return cached;
  try {
    const Resolved = path.dirname(require.resolve('node-pty/package.json'));
    const Directory = ResolvePackageDirectory(Resolved);
    EnsureHelperIsExecutable(Directory);
    AvoidForkOnWindows(Directory);
    const Loaded = require(PickRequireTarget(process.platform, Resolved, Directory)) as PtyModule;
    if (!Loaded || typeof Loaded.spawn !== 'function') {
      throw new Error('node-pty loaded without a spawn function');
    }
    const Module: PtyModule =
      process.platform === 'win32'
        ? {
            spawn: (File, Args, Options) => LetGoWhenShellEnds(Loaded.spawn(File, Args, Options)),
          }
        : Loaded;
    cached = { Module, Error: null };
  } catch (Err) {
    const Message = ErrorMessage(Err, 'The terminal component did not load');
    Logger.warn(`Live Terminal is not available on this machine: ${Message}`);
    cached = { Module: null, Error: Message };
  }
  return cached;
}

/** For tests: forget the result, or supply one. */
export function SetPtyLoadForTesting(Load: PtyLoad | null): void {
  cached = Load;
}
