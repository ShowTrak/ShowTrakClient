// Where a script's files are and how it is started on this machine: the
// platform's entry in the catalog, the folder a script ID names, and paths kept
// inside the scripts directory.
import fs from 'fs';

import type { ScriptCatalogWireEntry } from '@showtrak/protocol';
import type { ScriptLaunchState } from '../../types/client';
import { Manager as AppDataManager } from '../AppData';
import {
  IsSafeRelativePath,
  NormalizeScriptRelativePath,
  ResolveContainedPath,
  ResolveScriptFolder as ResolveScriptFolderIn,
  ResolveScriptCommand,
  type ScriptCommand,
} from '@showtrak/protocol/runtime';

// Ordered list of platform keys to try for the current OS, most specific first.
export function GetPlatformPreference(): string[] {
  if (process.platform === 'win32') return ['Windows'];
  if (process.platform === 'darwin') return ['macOS'];
  // Linux and Raspberry Pi use the same platform key.
  return ['Linux'];
}

// The path rules are shared with ShowTrak Server (@showtrak/protocol/runtime),
// so a script that resolves here resolves the same when the operator runs it
// on the server machine.
//
// Normalize a relative script path so it resolves correctly on this OS,
// regardless of how it was authored: backslashes become forward slashes and
// leading "./" segments go.
export function NormalizeRelativePath(value: unknown): string {
  return NormalizeScriptRelativePath(value);
}

// True when a server-supplied relative segment is safe to join onto a
// directory we own: no absolute, UNC or drive-letter path, no NUL byte, and
// no `..` component under EITHER separator (NormalizeRelativePath turns a
// Windows-style `..\evil` into a real traversal on every platform).
export function IsSafeRelativeSegment(value: unknown): boolean {
  return IsSafeRelativePath(value);
}

// Contain a server-supplied path segment inside a directory we own.
//
// Both `Script.ID` and a file entry's `Path` arrive from the server over the wire
// and are joined onto the scripts directory. Unchecked, a segment containing
// `..` - or an absolute path, which `path.join`/`path.resolve` let win
// outright - escapes the sandbox, and DownloadScripts will then write to it,
// chmod 0755 it and ultimately execute it. Adoption pins ServerIdentity, so
// this is not reachable by an unauthenticated peer, but the blast radius of a
// spoofed or compromised server should stop at the scripts directory.
//
// Returns the resolved absolute path, strictly inside Base, or null when the
// segment would escape.
export function ResolveContained(Base: string, ...Segments: string[]): string | null {
  return ResolveContainedPath(Base, ...Segments);
}

// Where a file the catalog lists belongs inside a script's folder, or null
// when its path would leave the folder. The server writes the path with its
// own separator: from a Windows server `lib\common.sh` is the file
// `common.sh` in the folder `lib`, here as much as there, and not a file
// with a backslash in its name.
export function ResolveListedFile(Folder: string, ListedPath: unknown): string | null {
  if (!IsSafeRelativeSegment(ListedPath)) return null;
  return ResolveContained(Folder, NormalizeRelativePath(ListedPath));
}

// A script's own folder. The ID is a folder name on the server (its catalog
// lists its scripts directory), so it has to be a single safe segment.
export function ResolveScriptFolder(ScriptID: unknown): string | null {
  return ResolveScriptFolderIn(AppDataManager.GetScriptsDirectory(), ScriptID);
}

// Resolve the relative script file to run for the current platform. Falls back
// to a legacy top-level "Path" for scripts authored before the cross-platform
// schema. Returns the relative path string, or null if nothing is defined.
export function ResolvePlatformScript(
  Script: ScriptCatalogWireEntry | null | undefined
): string | null {
  const Platforms = Script && Script.Platforms ? Script.Platforms : {};
  for (const key of GetPlatformPreference()) {
    const value = NormalizeRelativePath(Platforms[key]);
    if (value) return value;
  }
  // Legacy single-path scripts.
  const legacy = NormalizeRelativePath(Script && Script.Path);
  if (legacy) return legacy;
  return null;
}

export function ResolvePlatformArguments(
  Script: ScriptCatalogWireEntry | null | undefined
): string {
  const ArgumentMap = Script && Script.Arguments ? Script.Arguments : {};
  for (const key of GetPlatformPreference()) {
    const raw = ArgumentMap[key];
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value) return value;
  }
  return '';
}

export function GetScriptLaunchState(
  Script: ScriptCatalogWireEntry | null | undefined
): ScriptLaunchState {
  const ScriptID = Script && Script.ID ? String(Script.ID) : '';
  if (!Script || typeof Script !== 'object') {
    return { Enabled: false, DisabledReason: 'Invalid script configuration.' };
  }
  if (!ScriptID) {
    return { Enabled: false, DisabledReason: 'Script is missing an ID.' };
  }
  if (Script.isValid === false) {
    return {
      Enabled: false,
      DisabledReason: Script.ParseError
        ? String(Script.ParseError)
        : 'Invalid script configuration.',
    };
  }
  // `isEnabled` is the catalog's switch in every server release (3.0.0 on);
  // Script.json's own `Enabled` only ever appears inside `Config`.
  if (Script.isEnabled === false) {
    return { Enabled: false, DisabledReason: 'Script is disabled.' };
  }

  const RelativePath = ResolvePlatformScript(Script);
  if (!RelativePath) {
    return {
      Enabled: false,
      DisabledReason: 'No script is configured for this operating system.',
    };
  }

  const ScriptPath = ResolveScriptFolder(ScriptID);
  if (!ScriptPath) {
    return { Enabled: false, DisabledReason: 'Script ID is not a valid directory name.' };
  }
  if (!fs.existsSync(ScriptPath)) {
    return { Enabled: false, DisabledReason: 'Script path does not exist.', NotHere: true };
  }

  const TargetFile = ResolveContained(ScriptPath, RelativePath);
  if (!TargetFile) {
    return {
      Enabled: false,
      DisabledReason: 'Script path for this operating system escapes the scripts directory.',
    };
  }
  if (!fs.existsSync(TargetFile)) {
    return {
      Enabled: false,
      DisabledReason: 'Script file for this operating system was not found.',
      NotHere: true,
    };
  }

  return {
    Enabled: true,
    DisabledReason: '',
    RelativePath,
    ScriptPath: TargetFile,
  };
}

// The command that runs a script with these arguments, from its file extension and
// the current platform: the one ShowTrak Server uses for local runs too.
export function ResolveCommand(ScriptPath: string, Args: string[]): ScriptCommand {
  return ResolveScriptCommand(ScriptPath, Args);
}
