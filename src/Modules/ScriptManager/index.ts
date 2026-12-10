import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import type {
  ScriptCatalogWireEntry,
  ScriptConsoleFilter,
  ScriptFileEntry,
  VariableEnvironment,
} from '@showtrak/protocol';
import type { ScriptDeploymentState } from '@showtrak/protocol/client';
import type { ScriptLaunchState, TrayScriptEntry } from '../../types/client';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as AppDataManager } from '../AppData';
import { Manager as VariableStore } from '../Variables';
import { Manager as ServerTrust } from '../ServerTrust';
import { Manager as Elevation } from '../Elevation';
import type { ServerTrustState } from '@showtrak/protocol/client';
import { ErrorMessage, type Unverified } from '../Utils';
import {
  ChecksumBuffer,
  ChecksumFile,
  IsSafeRelativePath,
  NormalizeScriptRelativePath,
  ResolveContainedPath,
  ResolveScriptFolder,
  ResolveScriptLauncher,
  type ScriptLauncher,
} from '@showtrak/protocol/runtime';
import { IsRecord, ParseArgumentString } from '@showtrak/protocol/common';

const Logger = CreateLogger('ScriptManager');

/**
 * GET one script file from the server: over TLS held to the pinned certificate
 * when there is one, with fetch() over plain HTTP otherwise.
 */
async function FetchScriptFile(
  Url: string,
  Trust: ServerTrustState | null
): Promise<{ Ok: boolean; Status: number; StatusText: string; Body: Buffer }> {
  if (Trust) {
    const Response = await ServerTrust.Download(Url, Trust);
    return { Ok: Response.Status >= 200 && Response.Status < 300, ...Response };
  }
  const Response = await fetch(Url);
  return {
    Ok: Response.ok,
    Status: Response.status,
    StatusText: Response.statusText,
    // Not read when the request failed: the caller reports the status instead.
    Body: Response.ok ? Buffer.from(await Response.arrayBuffer()) : Buffer.alloc(0),
  };
}

/** Progress reporter passed through to the server's execution modal. */
export type ProgressReporter = (progress: number, statusText: string) => void;
/** Receives a running script's raw console output (for the server's console view). */
export type OutputReporter = (Stream: 'stdout' | 'stderr', Text: string) => void;

// The catalog as the server sent it (GetScripts). Typed as what ANY supported
// server sends, back to 3.0.0: entries from 3.0.0 - 3.2.x carry a single `Path`
// and no `Platforms`, and later fields arrived release by release.
let ScriptCache: ScriptCatalogWireEntry[] = [];
// Whether that catalog arrived over an encrypted connection. A script it marks
// as running as administrator is only run that way when it did: on a plain
// connection anybody on the network could have marked it.
let CatalogTrusted = false;
// Whether this client is, at this moment, on an encrypted connection to its
// server. Asked of whoever owns the connection (MainClient says how, see
// UseConnection); until somebody has, the answer is no. Nothing is run as
// administrator while it is no, whoever asked for the run.
let ConnectionEncrypted: () => boolean = () => false;
// Fetches the scripts from the server again (see Manager.UseConnection). Null
// until the module that owns the connection has said how.
let ResyncScripts: (() => Promise<void>) | null = null;
let LastAppliedDeploymentFingerprint: string | null = null;
let DeploymentStateLoaded = false;

/** Applied when a script carries no usable Timeout; matches the Server's default. */
const DEFAULT_SCRIPT_TIMEOUT_MS = 15000;
// How long the administrator helper is given to remove a folder (RemoveTree).
const HELPER_REMOVE_TIMEOUT_MS = 30000;
/**
 * How long a script run through the administrator helper may take to start.
 * The helper may have to be started first (the broker gives that 30 seconds and
 * says so when it fails); this is for a helper that connects and then never
 * starts the script. The script's own Timeout only counts once it is running.
 */
const HELPER_START_LIMIT_MS = 40000;
/** How long a timed-out script gets to exit on SIGTERM before it is SIGKILLed. */
const SCRIPT_KILL_GRACE_MS = 3000;
/** How much of a failing script's stderr is surfaced as its error. */
const SCRIPT_ERROR_TAIL_LENGTH = 500;

/**
 * A script process that is still running, and how to stop it.
 *
 * Tracked so the app can stop its own scripts on quit rather than leaving them
 * orphaned. `Abort` kills the DIRECT child only and fails the run with the
 * given message - see KillDirectChild for why it never kills the tree.
 */
interface RunningScript {
  Child: ScriptProcess;
  Abort: (Message: string) => void;
}

/**
 * The part of a child process a run uses: one this app started itself, or one
 * the administrator helper started for it (Modules/Elevation).
 */
interface ScriptProcess {
  stdout: { on(Event: 'data', Listener: (Data: Buffer) => void): unknown };
  stderr: { on(Event: 'data', Listener: (Data: Buffer) => void): unknown };
  on(Event: 'spawn', Listener: () => void): unknown;
  on(Event: 'error', Listener: (Err: Error) => void): unknown;
  on(
    Event: 'close',
    Listener: (Code: number | null, Signal: NodeJS.Signals | null) => void
  ): unknown;
  kill(Signal?: NodeJS.Signals): boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

/** How one run is asked for, beyond which script. */
export interface ExecuteOptions {
  /**
   * What the server said for this run: as administrator, or not. Left out for
   * a run this client starts itself (the tray, run on launch) and by a server
   * that predates the choice; the script's own setting in the catalog then
   * decides.
   */
  Elevated?: boolean | null;
  /**
   * For a run the server asked for: whether that request arrived over an
   * encrypted connection. Left out for a run this client starts itself. Either
   * way the client must be on an encrypted connection at that moment for the
   * run to have administrator rights (see ResolveElevation).
   */
  Encrypted?: boolean;
}
const RunningScripts = new Set<RunningScript>();

interface NormalizedFileEntry {
  Path: string;
  Type: string;
  Checksum: string | null;
}

const Internal = {
  GetDeploymentStatePath(): string {
    return path.join(AppDataManager.GetProfileDirectory(), 'ScriptDeploymentState.json');
  },

  NormalizeFileEntryForFingerprint(
    File: ScriptFileEntry | null | undefined
  ): NormalizedFileEntry | null {
    if (!File || typeof File !== 'object') return null;
    return {
      Path: String(File.Path || ''),
      Type: String(File.Type || ''),
      Checksum: File.Checksum ? String(File.Checksum) : null,
    };
  },

  // The fingerprint goes to the server in every heartbeat (ScriptsFingerprint)
  // and is compared with the server's own, so what is hashed here only changes
  // deliberately: test/script-catalog-generations.test.js pins it. (Servers from
  // 3.9.0 also hash each script's Icon, which this does not, so for a non-empty
  // catalog the two have not matched since.)
  BuildDeploymentFingerprint(Scripts: ScriptCatalogWireEntry[] | null | undefined): string {
    const Normalized = (Array.isArray(Scripts) ? Scripts : [])
      .map((Script) => {
        if (!Script || typeof Script !== 'object') return null;
        const Files = (Array.isArray(Script.Files) ? Script.Files : [])
          .map((File) => Internal.NormalizeFileEntryForFingerprint(File))
          .filter((File): File is NormalizedFileEntry => File !== null)
          .sort((A, B) => {
            if (A.Path === B.Path) return A.Type.localeCompare(B.Type);
            return A.Path.localeCompare(B.Path);
          });

        return {
          ID: String(Script.ID || ''),
          Name: String(Script.Name || ''),
          Description: String(Script.Description || ''),
          Colour: typeof Script.Colour === 'number' ? Script.Colour : 6,
          Weight: typeof Script.Weight === 'number' ? Script.Weight : 0,
          Confirmation: !!Script.Confirmation,
          Timeout: typeof Script.Timeout === 'number' ? Script.Timeout : 15000,
          Enabled: !!Script.isEnabled,
          Platforms: Script.Platforms || {},
          Arguments: Script.Arguments || {},
          ConsoleFilter:
            Script.ConsoleFilter && typeof Script.ConsoleFilter === 'object'
              ? {
                  Mode: String(Script.ConsoleFilter.Mode || 'none'),
                  Pattern: String(Script.ConsoleFilter.Pattern || ''),
                  Strip: Script.ConsoleFilter.Strip === true,
                }
              : { Mode: 'none', Pattern: '', Strip: false },
          isValid: Script.isValid !== false,
          ParseError: Script.ParseError ? String(Script.ParseError) : '',
          Files,
        };
      })
      .filter((Script): Script is NonNullable<typeof Script> => Script !== null)
      .sort((A, B) => A.ID.localeCompare(B.ID));

    return crypto.createHash('sha256').update(JSON.stringify(Normalized)).digest('hex');
  },

  LoadDeploymentState(): void {
    if (DeploymentStateLoaded) return;
    DeploymentStateLoaded = true;
    const StatePath = Internal.GetDeploymentStatePath();
    try {
      if (!fs.existsSync(StatePath)) {
        LastAppliedDeploymentFingerprint = null;
        return;
      }
      const Raw = fs.readFileSync(StatePath, 'utf-8');
      const Parsed: unknown = JSON.parse(Raw || '{}');
      const State: Unverified<ScriptDeploymentState> = IsRecord(Parsed) ? Parsed : {};
      const Stored = State.LastAppliedDeploymentFingerprint;
      LastAppliedDeploymentFingerprint = typeof Stored === 'string' ? Stored : null;
    } catch (Err) {
      Logger.warn(`Failed to load script deployment state: ${(Err as Error).message}`);
      LastAppliedDeploymentFingerprint = null;
    }
  },

  PersistDeploymentState(): void {
    const StatePath = Internal.GetDeploymentStatePath();
    const State: ScriptDeploymentState = {
      LastAppliedDeploymentFingerprint,
      UpdatedAt: Date.now(),
    };
    try {
      fs.writeFileSync(StatePath, JSON.stringify(State, null, 2));
    } catch (Err) {
      Logger.warn(`Failed to persist script deployment state: ${(Err as Error).message}`);
    }
  },

  // Ordered list of platform keys to try for the current OS, most specific first.
  GetPlatformPreference(): string[] {
    if (process.platform === 'win32') return ['Windows'];
    if (process.platform === 'darwin') return ['macOS'];
    // Linux and Raspberry Pi use the same platform key.
    return ['Linux'];
  },

  // The path rules are shared with ShowTrak Server (@showtrak/protocol/runtime),
  // so a script that resolves here resolves the same when the operator runs it
  // on the server machine.
  //
  // Normalize a relative script path so it resolves correctly on this OS,
  // regardless of how it was authored: backslashes become forward slashes and
  // leading "./" segments go.
  NormalizeRelativePath(value: unknown): string {
    return NormalizeScriptRelativePath(value);
  },

  // True when a server-supplied relative segment is safe to join onto a
  // directory we own: no absolute, UNC or drive-letter path, no NUL byte, and
  // no `..` component under EITHER separator (NormalizeRelativePath turns a
  // Windows-style `..\evil` into a real traversal on every platform).
  IsSafeRelativeSegment(value: unknown): boolean {
    return IsSafeRelativePath(value);
  },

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
  ResolveContained(Base: string, ...Segments: string[]): string | null {
    return ResolveContainedPath(Base, ...Segments);
  },

  // Where a file the catalog lists belongs inside a script's folder, or null
  // when its path would leave the folder. The server writes the path with its
  // own separator: from a Windows server `lib\common.sh` is the file
  // `common.sh` in the folder `lib`, here as much as there, and not a file
  // with a backslash in its name.
  ResolveListedFile(Folder: string, ListedPath: unknown): string | null {
    if (!Internal.IsSafeRelativeSegment(ListedPath)) return null;
    return Internal.ResolveContained(Folder, Internal.NormalizeRelativePath(ListedPath));
  },

  // A script's own folder. The ID is a folder name on the server (its catalog
  // lists its scripts directory), so it has to be a single safe segment.
  ResolveScriptFolder(ScriptID: unknown): string | null {
    return ResolveScriptFolder(AppDataManager.GetScriptsDirectory(), ScriptID);
  },

  // Resolve the relative script file to run for the current platform. Falls back
  // to a legacy top-level "Path" for scripts authored before the cross-platform
  // schema. Returns the relative path string, or null if nothing is defined.
  ResolvePlatformScript(Script: ScriptCatalogWireEntry | null | undefined): string | null {
    const Platforms = Script && Script.Platforms ? Script.Platforms : {};
    for (const key of Internal.GetPlatformPreference()) {
      const value = Internal.NormalizeRelativePath(Platforms[key]);
      if (value) return value;
    }
    // Legacy single-path scripts.
    const legacy = Internal.NormalizeRelativePath(Script && Script.Path);
    if (legacy) return legacy;
    return null;
  },

  ResolvePlatformArguments(Script: ScriptCatalogWireEntry | null | undefined): string {
    const ArgumentMap = Script && Script.Arguments ? Script.Arguments : {};
    for (const key of Internal.GetPlatformPreference()) {
      const raw = ArgumentMap[key];
      const value = typeof raw === 'string' ? raw.trim() : '';
      if (value) return value;
    }
    return '';
  },

  GetScriptLaunchState(Script: ScriptCatalogWireEntry | null | undefined): ScriptLaunchState {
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

    const RelativePath = Internal.ResolvePlatformScript(Script);
    if (!RelativePath) {
      return {
        Enabled: false,
        DisabledReason: 'No script is configured for this operating system.',
      };
    }

    const ScriptPath = Internal.ResolveScriptFolder(ScriptID);
    if (!ScriptPath) {
      return { Enabled: false, DisabledReason: 'Script ID is not a valid directory name.' };
    }
    if (!fs.existsSync(ScriptPath)) {
      return { Enabled: false, DisabledReason: 'Script path does not exist.' };
    }

    const TargetFile = Internal.ResolveContained(ScriptPath, RelativePath);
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
      };
    }

    return {
      Enabled: true,
      DisabledReason: '',
      RelativePath,
      ScriptPath: TargetFile,
    };
  },

  // Resolve how to launch a script based on its file extension and the current
  // platform: the table ShowTrak Server uses for local runs too. Returns
  // { command, args } for child_process.spawn.
  ResolveLauncher(ScriptPath: string): ScriptLauncher {
    return ResolveScriptLauncher(ScriptPath);
  },

  // Compile a script's optional ConsoleFilter ({ Mode, Pattern }) into a line
  // predicate, or return null when no filtering should be applied. Filtering is
  // intentionally done on the CLIENT so scripts control what console output the
  // server ever sees. Mode "none" (or an empty pattern) disables the filter; an
  // uncompilable regex is treated as "no filter" so a bad pattern never silences
  // all output.
  CompileConsoleFilter(
    ConsoleFilter: ScriptConsoleFilter | null | undefined
  ): ((line: string) => boolean) | null {
    if (!ConsoleFilter || typeof ConsoleFilter !== 'object') return null;
    const Mode = String(ConsoleFilter.Mode || 'none');
    const Pattern = typeof ConsoleFilter.Pattern === 'string' ? ConsoleFilter.Pattern.trim() : '';
    if (Mode === 'none' || !Pattern) return null;

    if (Mode === 'startsWith') return (line: string) => line.startsWith(Pattern);
    if (Mode === 'regex') {
      let Regex: RegExp;
      try {
        Regex = new RegExp(Pattern);
      } catch (Err) {
        Logger.warn(
          `Invalid console filter regex "${Pattern}" (${(Err as Error).message}); filter disabled`
        );
        return null;
      }
      return (line: string) => Regex.test(line);
    }
    // Default / "includes".
    return (line: string) => line.includes(Pattern);
  },

  // Compile a script's optional ConsoleFilter into a strip transform, or return
  // null when nothing should be stripped. When ConsoleFilter.Strip is true the
  // matched text is removed from a surfaced line, leaving only the remainder
  // (trimmed). Only applied to lines that already passed CompileConsoleFilter.
  // An uncompilable regex disables stripping (the whole line is surfaced as-is).
  CompileConsoleStrip(
    ConsoleFilter: ScriptConsoleFilter | null | undefined
  ): ((line: string) => string) | null {
    if (!ConsoleFilter || typeof ConsoleFilter !== 'object') return null;
    if (ConsoleFilter.Strip !== true) return null;
    const Mode = String(ConsoleFilter.Mode || 'none');
    const Pattern = typeof ConsoleFilter.Pattern === 'string' ? ConsoleFilter.Pattern.trim() : '';
    if (Mode === 'none' || !Pattern) return null;

    if (Mode === 'startsWith') {
      return (line: string) =>
        line.startsWith(Pattern) ? line.slice(Pattern.length).trim() : line;
    }
    if (Mode === 'regex') {
      let Regex: RegExp;
      try {
        Regex = new RegExp(Pattern, 'g');
      } catch (Err) {
        Logger.warn(
          `Invalid console filter regex "${Pattern}" (${(Err as Error).message}); strip disabled`
        );
        return null;
      }
      return (line: string) => line.replace(Regex, '').trim();
    }
    // Default / "includes": remove every occurrence of the pattern.
    return (line: string) => line.split(Pattern).join('').trim();
  },

  // The timeout a script runs under: its own Timeout when that is a positive
  // number (the same rule the Server applies when it arms its watchdog),
  // otherwise the default.
  ResolveTimeoutMs(Script: ScriptCatalogWireEntry | null | undefined): number {
    const Timeout = Script ? Script.Timeout : undefined;
    return typeof Timeout === 'number' && Number.isFinite(Timeout) && Timeout > 0
      ? Timeout
      : DEFAULT_SCRIPT_TIMEOUT_MS;
  },

  // "15s", "1.5s" - the timeout as an operator would write it.
  FormatTimeout(TimeoutMs: number): string {
    return `${Number((TimeoutMs / 1000).toFixed(1))}s`;
  },

  // The end of a script's stderr, which is where the reason it failed almost
  // always is. Capped so a chatty script cannot flood the execution panel (the
  // Server also truncates errors, at 2048 characters).
  TailText(Text: string, MaxLength = SCRIPT_ERROR_TAIL_LENGTH): string {
    const Trimmed = String(Text || '').trim();
    if (Trimmed.length <= MaxLength) return Trimmed;
    return `…${Trimmed.slice(-MaxLength).trimStart()}`;
  },

  // Stop a script process - the DIRECT child only, never its process tree.
  //
  // This is deliberate. Show scripts routinely exist to launch the show itself
  // (QLab, a media server, a kiosk browser), and those applications are
  // descendants of the script process. A tree kill on timeout or on quit would
  // take the show down with the script, which is far worse than a script that
  // overstayed its timeout. So only the launcher process we spawned is
  // signalled; anything it started is left running.
  //
  // POSIX gets SIGTERM first so a script can clean up, then SIGKILL if it is
  // still alive after a short grace. On Windows, kill() is already a hard
  // TerminateProcess of that one process.
  KillDirectChild(Child: ScriptProcess): void {
    try {
      Child.kill();
    } catch (Err) {
      Logger.warn(`Failed to stop script process: ${(Err as Error).message}`);
    }
    if (process.platform === 'win32') return;
    const Escalation = setTimeout(() => {
      if (Child.exitCode !== null || Child.signalCode !== null) return;
      try {
        Child.kill('SIGKILL');
      } catch (Err) {
        Logger.warn(`Failed to force-stop script process: ${(Err as Error).message}`);
      }
    }, SCRIPT_KILL_GRACE_MS);
    if (typeof Escalation.unref === 'function') Escalation.unref();
  },

  // Whether this run is to have administrator rights, and how it gets them.
  // Answers [why it cannot be run, null] or [null, whether to start it through
  // the helper]. A script asked to run as administrator is never quietly run
  // without: it would fail half way through whatever it was meant to do.
  ResolveElevation(
    Script: ScriptCatalogWireEntry,
    Options: ExecuteOptions
  ): [string, null] | [null, boolean] {
    const Said = typeof Options.Elevated === 'boolean';
    const Wanted = Said ? Options.Elevated === true : Script.Elevated === true;
    if (!Wanted) return [null, false];
    const Mode = Elevation.Mode();
    // This app already has the rights: everything it starts does too.
    if (Mode === 'native') return [null, false];
    // Whoever asked - the server, somebody at the tray, the launch action -
    // and whether or not the request said how the script is to run: the
    // rights are only given while this client is on an encrypted connection to
    // its server, and a request from the server has to have come over it. On a
    // plain connection anybody on the network can send a request, with or
    // without that word in it.
    if (Options.Encrypted === false || !ConnectionEncrypted()) {
      return [
        'This script is set to run as administrator, which needs an encrypted connection to the server.',
        null,
      ];
    }
    // What will be run is what this client holds of the script, so that too
    // has to have come over an encrypted connection (see VerifyDeployedFiles).
    if (!CatalogTrusted) {
      return [
        'This script is set to run as administrator, and its details have not arrived over the encrypted connection yet. Try again in a moment.',
        null,
      ];
    }
    if (Mode !== 'helper') {
      return [
        'This script is set to run as administrator, and the administrator helper is not installed on this client.',
        null,
      ];
    }
    return [null, true];
  },

  // Write one deployed file. A script that ran as administrator may have
  // rewritten one of its own files, which is then root's and cannot be opened
  // for writing by this account; the folder is still this account's, so the
  // file can be taken away and written afresh.
  WriteDeployedFile(FilePath: string, Contents: Buffer): void {
    try {
      fs.writeFileSync(FilePath, Contents);
    } catch (Err) {
      const Code = (Err as NodeJS.ErrnoException).code;
      if (Code !== 'EACCES' && Code !== 'EPERM') throw Err;
      fs.rmSync(FilePath, { force: true });
      fs.writeFileSync(FilePath, Contents);
    }
  },

  // What is in a script's folder that the catalog does not list for it: a file
  // an older version of the script had, one the script wrote for itself, or one
  // something else put there. Answers their full paths, outermost first (a
  // folder that is not listed is named once, not once for each thing in it).
  //
  // The catalog checks a script's own files; it says nothing of anything else
  // lying beside them, and a script that reads `./settings` or starts
  // `./helper` takes whatever is there. For one that runs as administrator
  // that is somebody else's file run as administrator.
  //
  // Names are compared as the file system compares them (`Run.bat` is
  // `run.bat` on Windows and macOS). A link is looked at as the link it is and
  // never followed.
  FindUnlistedFiles(Folder: string, Files: ScriptCatalogWireEntry['Files']): string[] {
    const Fold = (Name: string): string =>
      process.platform === 'linux' ? Name : Name.toLowerCase();
    // Every listed path, and every folder on the way to it.
    const Listed = new Set<string>();
    for (const File of Array.isArray(Files) ? Files : []) {
      if (!File || typeof File.Path !== 'string') continue;
      const Parts = Internal.NormalizeRelativePath(File.Path).split('/').filter(Boolean);
      for (let Depth = 1; Depth <= Parts.length; Depth += 1) {
        Listed.add(Fold(Parts.slice(0, Depth).join('/')));
      }
    }
    const Unlisted: string[] = [];
    const Walk = (Directory: string, Relative: string): void => {
      let Entries: fs.Dirent[];
      try {
        Entries = fs.readdirSync(Directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const Entry of Entries) {
        const Name = Relative ? `${Relative}/${Entry.name}` : Entry.name;
        const Full = path.join(Directory, Entry.name);
        if (!Listed.has(Fold(Name))) Unlisted.push(Full);
        else if (Entry.isDirectory()) Walk(Full, Name);
      }
    };
    Walk(Folder, '');
    return Unlisted;
  },

  // Remove a file or a folder and everything in it, from under the scripts
  // directory. A script that ran as administrator may have left a folder with
  // files in it there: that folder is root's, and this account cannot empty
  // it. When that is what stops the removal, and this client has the
  // administrator helper, the helper is asked to remove it instead (macOS and
  // Linux; on Windows what an elevated script writes into the profile stays
  // this account's to delete). Throws when it is still there afterwards.
  async RemoveTree(Target: string): Promise<void> {
    let Failure: Error;
    try {
      fs.rmSync(Target, { recursive: true, force: true });
      return;
    } catch (Err) {
      Failure = Err as Error;
    }
    const Code = (Failure as NodeJS.ErrnoException).code;
    const Denied = Code === 'EACCES' || Code === 'EPERM' || Code === 'ENOTEMPTY';
    if (!Denied || process.platform === 'win32' || Elevation.Mode() !== 'helper') throw Failure;
    // Only ever something inside the scripts directory, named by where it
    // really is: the helper removes exactly the path it is given.
    const Contained = Internal.ResolveInsideScriptsDirectory(Target);
    if (!Contained) throw Failure;
    Logger.log(`${Target} cannot be removed by this account; asking the administrator helper`);
    try {
      await Internal.RemoveThroughHelper(Contained);
    } catch (Err) {
      Logger.warn(`The administrator helper could not remove ${Target}: ${(Err as Error).message}`);
    }
    if (Internal.StillExists(Target)) throw Failure;
  },

  StillExists(Target: string): boolean {
    try {
      fs.lstatSync(Target);
      return true;
    } catch {
      return false;
    }
  },

  // Where `Target` really is, when that is strictly inside the scripts
  // directory; null otherwise. The folder it is in is followed through any
  // links, the last name is not: a link is removed as the link it is.
  ResolveInsideScriptsDirectory(Target: string): string | null {
    try {
      const Root = fs.realpathSync.native(AppDataManager.GetScriptsDirectory());
      const Parent = fs.realpathSync.native(path.dirname(Target));
      const Real = path.join(Parent, path.basename(Target));
      if (Parent !== Root && !Parent.startsWith(Root + path.sep)) return null;
      return Real === Root ? null : Real;
    } catch {
      return null;
    }
  },

  RemoveThroughHelper(Target: string): Promise<void> {
    return new Promise((Resolve, Reject) => {
      const Child = Elevation.SpawnPipe({
        File: '/bin/rm',
        Args: ['-rf', '--', Target],
        Cwd: null,
        Env: {},
      });
      let Settled = false;
      const Settle = (Err: Error | null): void => {
        if (Settled) return;
        Settled = true;
        clearTimeout(Timer);
        if (Err) Reject(Err);
        else Resolve();
      };
      const Timer = setTimeout(() => {
        Internal.KillDirectChild(Child);
        Settle(new Error('it took too long'));
      }, HELPER_REMOVE_TIMEOUT_MS);
      Child.on('error', (Err: Error) => Settle(Err));
      Child.on('close', (ExitCode: number | null) =>
        Settle(ExitCode === 0 ? null : new Error(`rm ended with code ${String(ExitCode)}`))
      );
    });
  },

  // Take away what the catalog does not list for a script, so its folder holds
  // the server's files and nothing else. Answers what could not be removed.
  async RemoveUnlistedFiles(
    Folder: string,
    Files: ScriptCatalogWireEntry['Files']
  ): Promise<string[]> {
    const Left: string[] = [];
    for (const Extra of Internal.FindUnlistedFiles(Folder, Files)) {
      try {
        await Internal.RemoveTree(Extra);
        Logger.log(`Removed ${Extra}: not one of the script's files on the server`);
      } catch (Err) {
        Left.push(Extra);
        Logger.warn(
          `Could not remove ${Extra}, which is not one of the script's files on the server: ${(Err as Error).message}`
        );
      }
    }
    return Left;
  },

  // Take away the folders of scripts the server no longer has. `Scripts` is
  // the whole catalog, and a script that is not in it cannot be run from
  // anywhere, so its files are only something left lying about. Names are
  // compared as the file system compares them. Answers what could not be
  // removed.
  async RemoveUnlistedScripts(
    ScriptsDirectory: string,
    Scripts: ScriptCatalogWireEntry[]
  ): Promise<string[]> {
    const Fold = (Name: string): string =>
      process.platform === 'linux' ? Name : Name.toLowerCase();
    const Listed = new Set<string>();
    for (const Script of Scripts) {
      if (Script && typeof Script.ID === 'string') Listed.add(Fold(Script.ID.trim()));
    }
    let Entries: string[];
    try {
      Entries = fs.readdirSync(ScriptsDirectory);
    } catch {
      return [];
    }
    const Left: string[] = [];
    for (const Name of Entries) {
      if (Listed.has(Fold(Name))) continue;
      const Full = path.join(ScriptsDirectory, Name);
      try {
        await Internal.RemoveTree(Full);
        Logger.log(`Removed ${Full}: the server no longer has this script`);
      } catch (Err) {
        Left.push(Full);
        Logger.warn(
          `Could not remove ${Full}, a script the server no longer has: ${(Err as Error).message}`
        );
      }
    }
    return Left;
  },

  // Before a script is given administrator rights: are its files here the ones
  // the server has, and is there nothing else beside them (FindUnlistedFiles)? The catalog names every file with a checksum, and arrived
  // encrypted from the pinned server (ResolveElevation saw to that), but the
  // files may have been fetched earlier, over a connection anybody on the
  // network could have changed them on. Answers why not, or null.
  //
  // An ordinary run makes no such check, as it never has: it runs whatever was
  // last deployed.
  //
  // `EntryPoint` is the file that will be started. It has to be one of the
  // files the catalog vouches for: a manifest can name a file the server no
  // longer has, and one of that name may still be lying here from before.
  async VerifyDeployedFiles(
    Script: ScriptCatalogWireEntry,
    EntryPoint: string
  ): Promise<string | null> {
    const Stale =
      'This script is set to run as administrator, and its files on this client are not the ones the server has. Syncing them again did not put that right; the client log says which file.';
    const Folder = Internal.ResolveScriptFolder(Script.ID);
    const Files = Array.isArray(Script.Files) ? Script.Files : [];
    if (!Folder || Files.length === 0) return Stale;
    // Compared as the files they are on disk, not as they are spelt: Windows
    // and macOS take `Run.bat` for `run.bat`.
    const OnDisk = (File: string): string | null => {
      try {
        return fs.realpathSync.native(File);
      } catch {
        return null;
      }
    };
    const Started = OnDisk(EntryPoint);
    if (!Started) return Stale;
    let EntryPointChecked = false;
    for (const File of Files) {
      if (!File || File.Type === 'directory') continue;
      const FilePath = Internal.ResolveListedFile(Folder, File.Path);
      // A file the server could not put a checksum to cannot be vouched for.
      if (!FilePath || !File.Checksum) return Stale;
      const Actual = await ChecksumFile(FilePath, (Message) => Logger.debug(Message));
      if (Actual !== File.Checksum) {
        Logger.warn(`${FilePath} is not the file the server has`);
        return Stale;
      }
      if (OnDisk(FilePath) === Started) EntryPointChecked = true;
    }
    if (!EntryPointChecked) return Stale;
    const Extra = Internal.FindUnlistedFiles(Folder, Files);
    if (Extra.length > 0) {
      Logger.warn(`Not one of the script's files on the server: ${Extra.join(', ')}`);
      return Stale;
    }
    return null;
  },

  async RunScriptFile(
    ScriptPath: string,
    ExtraArgs: string[] = [],
    OnProgress?: ProgressReporter,
    ConsoleFilter: ScriptConsoleFilter | null = null,
    Variables: VariableEnvironment | null = null,
    TimeoutMs: number = DEFAULT_SCRIPT_TIMEOUT_MS,
    OnOutput: OutputReporter | null = null,
    // Start it through the administrator helper instead of from this process.
    ThroughHelper = false
  ): Promise<string> {
    const Report: ProgressReporter = typeof OnProgress === 'function' ? OnProgress : () => {};
    return new Promise((resolve, reject) => {
      const { spawn } = require('child_process') as typeof import('child_process');

      const Launcher = Internal.ResolveLauncher(ScriptPath);

      // Ensure the script is executable on POSIX platforms before launching it.
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(ScriptPath, 0o755);
        } catch (chmodError) {
          Logger.warn(
            `Unable to set executable bit on ${ScriptPath}: ${(chmodError as Error).message}`
          );
        }
      }

      // Show variables are injected here and ONLY here, which is what makes them
      // reach every execution path - server dispatch, the tray menu and the
      // run-on-launch action all arrive at this one spawn.
      //
      // process.env must be spread in: passing `env` at all means we own the
      // whole block, and a script that lost PATH would fail in a way that looks
      // nothing like a variable problem. Show variables go last so they win, but
      // every name is prefixed SHOWTRAK_VAR_ (enforced in Modules/Variables), so
      // in practice they cannot collide with anything the OS provides.
      const ScriptEnvironment = { ...process.env, ...(Variables || {}) };

      // The same launcher, arguments, folder and environment either way. Run
      // by the helper, the script is the helper's child: stopping it (on
      // timeout, or when this app quits) is asked of the helper, and reaches
      // the same one process.
      const Child: ScriptProcess = ThroughHelper
        ? Elevation.SpawnPipe({
            File: Launcher.command,
            Args: Launcher.args.concat(ExtraArgs),
            Cwd: path.dirname(ScriptPath),
            Env: ScriptEnvironment as Record<string, string>,
          })
        : spawn(Launcher.command, Launcher.args.concat(ExtraArgs), {
            cwd: path.dirname(ScriptPath),
            windowsHide: true,
            env: ScriptEnvironment,
          });

      // Exactly one outcome per run, whichever of close / error / timeout / quit
      // gets there first.
      let Settled = false;
      let TimeoutTimer: NodeJS.Timeout | null = null;
      const Tracked: RunningScript = {
        Child,
        Abort: (Message: string) => {
          if (Settled) return;
          Internal.KillDirectChild(Child);
          Fail(new Error(Message));
        },
      };
      const Finish = () => {
        Settled = true;
        if (TimeoutTimer) clearTimeout(TimeoutTimer);
        if (FlushTimer) clearTimeout(FlushTimer);
        RunningScripts.delete(Tracked);
      };
      const Fail = (Err: Error) => {
        if (Settled) return;
        Finish();
        reject(Err);
      };
      const Succeed = (Output: string) => {
        if (Settled) return;
        Finish();
        resolve(Output);
      };
      RunningScripts.add(Tracked);

      // The process is now live - the server treats the Running stage (progress
      // >= 50) as the spinner state; StatusText from here on is live console tail.
      Child.on('spawn', () => Report(65, 'Running'));

      let StdOut = '';
      let StdErr = '';

      // Tail the console: surface the most recent non-empty output line as the
      // running StatusText so it shows inline in the server's execution modal.
      // Emits are throttled (trailing edge) so chatty scripts don't flood the
      // socket, and capped in length (the server also enforces a 512-char limit).
      // When the script defines a ConsoleFilter, only lines matching it are
      // surfaced (see CompileConsoleFilter); non-matching output is still captured
      // in StdOut/StdErr but never becomes the live status tail.
      const MatchesConsoleFilter = Internal.CompileConsoleFilter(ConsoleFilter);
      const StripConsoleFilter = Internal.CompileConsoleStrip(ConsoleFilter);
      let LatestLine = '';
      let LastSentLine = '';
      let FlushTimer: NodeJS.Timeout | null = null;
      const ExtractLastLine = (text: string): string => {
        const lines = String(text).split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const trimmed = (lines[i] ?? '').trim();
          if (!trimmed) continue;
          if (MatchesConsoleFilter && !MatchesConsoleFilter(trimmed)) continue;
          if (StripConsoleFilter) {
            // Surface only the remainder after removing the matched text; an
            // empty remainder means nothing useful to show, so keep scanning
            // earlier lines for the most recent meaningful tail.
            const stripped = StripConsoleFilter(trimmed);
            if (!stripped) continue;
            return stripped;
          }
          return trimmed;
        }
        return '';
      };
      const FlushLine = () => {
        FlushTimer = null;
        if (!LatestLine || LatestLine === LastSentLine) return;
        LastSentLine = LatestLine;
        Report(65, LatestLine.slice(0, 200));
      };
      const QueueOutput = (chunk: string) => {
        const line = ExtractLastLine(chunk);
        if (!line) return;
        LatestLine = line;
        if (FlushTimer) return;
        FlushTimer = setTimeout(FlushLine, 200);
        if (FlushTimer && typeof FlushTimer.unref === 'function') FlushTimer.unref();
      };

      // Output keeps being READ after the run has settled, but is discarded. A
      // process the script launched can inherit these pipes and outlive it; if
      // we stopped draining them it would block the moment it wrote, and
      // destroying them would hand it EPIPE - either of which can take down the
      // very show application the script started.
      //
      // No encoding is set on these pipes, so each chunk arrives as a Buffer.
      Child.stdout.on('data', (data: Buffer) => {
        if (Settled) return;
        const text = data.toString();
        StdOut += text;
        QueueOutput(text);
        if (OnOutput) OnOutput('stdout', text);
      });
      Child.stderr.on('data', (data: Buffer) => {
        if (Settled) return;
        const text = data.toString();
        StdErr += text;
        QueueOutput(text);
        if (OnOutput) OnOutput('stderr', text);
      });

      Child.on('error', (error) => {
        if (Settled) return;
        Logger.error(`Error executing script: ${error.message}`);
        Fail(error);
      });

      Child.on('close', (code, signal) => {
        // Stop tailing; the Complete response now owns the final StatusText.
        if (Settled) return;
        if (code === 0) {
          Logger.success(`Script executed successfully: ${StdOut}`);
          Succeed(StdOut);
          return;
        }
        // A non-zero exit is a failed run. Its stderr is usually the reason, so
        // that is what the operator sees; the exit code is the fallback.
        const Message =
          Internal.TailText(StdErr) ||
          (code === null && signal
            ? `Script was stopped by ${signal}.`
            : `Script exited with code ${code}.`);
        Logger.warn(`Script exited non-zero (${code ?? signal}): ${Message}`);
        Fail(new Error(Message));
      });

      // The script's Timeout is enforced here, so it applies to every run path
      // (server dispatch, tray, run-on-launch). On expiry the run fails at once
      // rather than waiting for 'close': a process the script launched can hold
      // the output pipes open indefinitely, so 'close' may never come.
      const Arm = (Limit: number, Message: string, Note: string): void => {
        if (TimeoutTimer) clearTimeout(TimeoutTimer);
        TimeoutTimer = setTimeout(() => {
          Logger.warn(`${Note} after ${Limit}ms; stopping it: ${ScriptPath}`);
          Tracked.Abort(Message);
        }, Limit);
        if (typeof TimeoutTimer.unref === 'function') TimeoutTimer.unref();
      };
      const ArmScriptTimeout = (): void => {
        const Limit = Math.max(1, Number(TimeoutMs) || DEFAULT_SCRIPT_TIMEOUT_MS);
        Arm(Limit, `Script timed out after ${Internal.FormatTimeout(Limit)}.`, 'Script timed out');
      };
      if (!Settled) {
        if (ThroughHelper) {
          // The helper may have to be started before it can start the script,
          // and that is not the script's time: a script given three seconds
          // would otherwise fail whenever the helper was not already running.
          // Its own clock starts when it does. (Stopped before then, it is
          // never started at all: see the broker.)
          Arm(
            HELPER_START_LIMIT_MS,
            'The administrator helper did not start the script in time.',
            'The administrator helper had not started the script'
          );
          Child.on('spawn', () => {
            if (!Settled) ArmScriptTimeout();
          });
        } else {
          ArmScriptTimeout();
        }
      }
    });
  },
};

export const Manager = {
  /**
   * How this module finds out whether the client is on an encrypted connection
   * to its server right now, and how it has the scripts fetched from that
   * server again (`Resync`: the catalog and every file that differs, as Deploy
   * Scripts does). Called once, by the module that owns the connection.
   */
  UseConnection(IsEncrypted: () => boolean, Resync: (() => Promise<void>) | null = null): void {
    ConnectionEncrypted = IsEncrypted;
    ResyncScripts = Resync;
  },

  async SetScripts(
    Scripts: ScriptCatalogWireEntry[] | null | undefined,
    // Whether the catalog arrived over an encrypted connection.
    Options: { Trusted?: boolean } = {}
  ): Promise<void> {
    ScriptCache = Scripts || [];
    CatalogTrusted = Options.Trusted === true;
    BroadcastManager.emit('ScriptsUpdated', Manager.GetScripts());
  },

  GetScripts(): ScriptCatalogWireEntry[] {
    return Array.isArray(ScriptCache) ? ScriptCache.slice() : [];
  },

  GetTrayScriptEntries(): TrayScriptEntry[] {
    return Manager.GetScripts()
      .filter((Script) => Script && typeof Script === 'object')
      .sort((A, B) => {
        const weightDelta = (Number(A.Weight) || 0) - (Number(B.Weight) || 0);
        if (weightDelta !== 0) return weightDelta;
        const nameDelta = String(A.Name || '').localeCompare(String(B.Name || ''));
        if (nameDelta !== 0) return nameDelta;
        return String(A.ID || '').localeCompare(String(B.ID || ''));
      })
      .map((Script) => {
        const LaunchState = Internal.GetScriptLaunchState(Script);
        return {
          Script,
          Enabled: !!LaunchState.Enabled,
          DisabledReason: LaunchState.DisabledReason || '',
        };
      });
  },

  async GetExpectedDeploymentFingerprint(
    Scripts: ScriptCatalogWireEntry[] | null = null
  ): Promise<string> {
    const TargetScripts = Array.isArray(Scripts) ? Scripts : ScriptCache;
    return Internal.BuildDeploymentFingerprint(TargetScripts || []);
  },

  async GetLastAppliedDeploymentFingerprint(): Promise<string | null> {
    Internal.LoadDeploymentState();
    return LastAppliedDeploymentFingerprint;
  },

  // Resolve a script by ID (from the in-RAM cache, which may have been hydrated
  // from disk at launch) and report whether it is runnable on this platform.
  // Used by the run-on-launch flow to decide whether to show the countdown.
  GetLaunchState(ScriptID: string): {
    Found: boolean;
    Enabled: boolean;
    DisabledReason: string;
    Name: string | null;
  } {
    const Script = ScriptCache.find((s) => s && s.ID === ScriptID);
    if (!Script) {
      return { Found: false, Enabled: false, DisabledReason: 'Script not found.', Name: null };
    }
    const State = Internal.GetScriptLaunchState(Script);
    return {
      Found: true,
      Enabled: !!State.Enabled,
      DisabledReason: State.DisabledReason || '',
      Name: Script.Name ? String(Script.Name) : ScriptID,
    };
  },

  async Execute(
    _RequestID: string,
    ScriptID: string,
    OnProgress?: ProgressReporter,
    // Resolved by the server at dispatch time and therefore fresher than the
    // pushed cache - a script that waited its turn in the queue runs with the
    // values current when it actually started. Absent for tray and launch runs
    // (and from a server too old to send them), which fall back to the cache.
    Variables: VariableEnvironment | null = null,
    // Raw console output as it is written, for servers that show a console.
    OnOutput: OutputReporter | null = null,
    Options: ExecuteOptions = {}
  ): Promise<[string | null, boolean]> {
    // OnProgress(Progress:0-100, StatusText) lets the server render a live
    // progress bar / running spinner. It is optional so other callers still work.
    const Report: ProgressReporter = typeof OnProgress === 'function' ? OnProgress : () => {};
    const Found = ScriptCache.find((s) => s.ID === ScriptID);
    if (!Found) return ['Script not found.', false];
    let Script: ScriptCatalogWireEntry = Found;
    Logger.log(`Executing script: ${Script.Name} (${Script.ID})`);
    try {
      Report(10, 'Preparing');
      let LaunchState = Internal.GetScriptLaunchState(Script);
      if (!LaunchState.Enabled || !LaunchState.ScriptPath) {
        Logger.error(`Script is not runnable on this platform: ${LaunchState.DisabledReason}`);
        return [LaunchState.DisabledReason, false];
      }
      let [Refusal, ThroughHelper] = Internal.ResolveElevation(Script, Options);
      if (Refusal) {
        Logger.error(`Script will not be run as administrator: ${Refusal}`);
        return [Refusal, false];
      }
      if (ThroughHelper) {
        let Stale = await Internal.VerifyDeployedFiles(Script, LaunchState.ScriptPath);
        if (Stale && ResyncScripts) {
          // Not what the server has: put right by fetching the scripts again,
          // as Deploy Scripts would, and then judged afresh. Nobody has to
          // notice and deploy by hand first.
          Logger.warn(
            `${Script.Name}: its files here are not the ones the server has; syncing scripts again`
          );
          Report(15, 'Syncing scripts');
          try {
            await ResyncScripts();
          } catch (Err) {
            Logger.warn(`Syncing scripts again failed: ${ErrorMessage(Err, 'no reason given')}`);
          }
          // The sync brought the catalog as it is now: everything decided
          // from the old one is decided again.
          const Again = ScriptCache.find((s) => s.ID === ScriptID);
          if (!Again) return ['Script not found.', false];
          Script = Again;
          LaunchState = Internal.GetScriptLaunchState(Script);
          if (!LaunchState.Enabled || !LaunchState.ScriptPath) {
            Logger.error(`Script is not runnable on this platform: ${LaunchState.DisabledReason}`);
            return [LaunchState.DisabledReason, false];
          }
          [Refusal, ThroughHelper] = Internal.ResolveElevation(Script, Options);
          if (Refusal) {
            Logger.error(`Script will not be run as administrator: ${Refusal}`);
            return [Refusal, false];
          }
          Stale = ThroughHelper
            ? await Internal.VerifyDeployedFiles(Script, LaunchState.ScriptPath)
            : null;
        }
        if (Stale) {
          Logger.error(`Script will not be run as administrator: ${Stale}`);
          return [Stale, false];
        }
      }
      const PlatformArgString = Internal.ResolvePlatformArguments(Script);
      // Split the same way the Server splits a script it runs on its own
      // machine (@showtrak/protocol/common), so a script gets the same argv
      // wherever it runs.
      const PlatformArgs = ParseArgumentString(PlatformArgString);
      Report(30, 'Launching');
      await Internal.RunScriptFile(
        LaunchState.ScriptPath,
        PlatformArgs,
        Report,
        Script.ConsoleFilter,
        Variables || VariableStore.GetEnvironment(),
        Internal.ResolveTimeoutMs(Script),
        OnOutput,
        ThroughHelper === true
      );
      Logger.success(`Script ${Script.Name} executed successfully`);
      return [null, true];
    } catch (error) {
      Logger.error(`Error executing script ${Script.Name}`, error);
      // The real reason goes back to the operator. Never an empty string: the
      // Server reads a falsy error as success.
      const Message = ErrorMessage(error, '').trim();
      return [Message || 'Failed to run script.', false];
    }
  },

  // Stop every script this client is still running - direct child processes
  // only, so anything a script launched keeps running (see KillDirectChild).
  // Called on app quit. Returns how many were stopped.
  StopRunningScripts(Reason = 'Script was stopped because ShowTrak Client is quitting.'): number {
    const Running = Array.from(RunningScripts);
    for (const Entry of Running) Entry.Abort(Reason);
    return Running.length;
  },

  async DeleteScripts(): Promise<void> {
    ScriptCache = [];
    CatalogTrusted = false;
    const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
    if (fs.existsSync(ScriptsDirectory)) {
      // One script at a time: a folder this account cannot empty (see
      // RemoveTree) then costs that script's leftovers, not everybody's.
      const Left = await Internal.RemoveUnlistedScripts(ScriptsDirectory, []);
      if (Left.length > 0) {
        throw new Error(`Could not delete ${Left.join(', ')}. The client log says why.`);
      }
      Logger.success(`Deleted all scripts from ${ScriptsDirectory}`);
    }
    fs.mkdirSync(ScriptsDirectory, { recursive: true });
    Internal.LoadDeploymentState();
    LastAppliedDeploymentFingerprint = null;
    Internal.PersistDeploymentState();
    BroadcastManager.emit('ScriptsUpdated', Manager.GetScripts());
    return;
  },

  async DownloadScripts(
    IP: string,
    Port: number,
    Scripts: ScriptCatalogWireEntry[] | null | undefined,
    // The pinned server, when the connection that asked for this is encrypted:
    // the files are then fetched over TLS and held to the same certificate.
    Options: { Trust?: ServerTrustState | null } = {}
  ): Promise<void> {
    const Trust = Options.Trust || null;
    ScriptCache = Scripts || [];
    CatalogTrusted = Trust !== null;

    Logger.log(`Updating scripts from server ${IP}:${Port}`);

    const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
    const Failures: string[] = [];

    for (const Script of Scripts || []) {
      if (!Script || !Script.ID) {
        Failures.push('Invalid command JSON (Script.json): missing script ID');
        continue;
      }
      if (Script.isValid === false) {
        const ParseError = Script.ParseError ? ` (${Script.ParseError})` : '';
        Failures.push(`Invalid command JSON (Script.json) for ${Script.ID}${ParseError}`);
        continue;
      }

      const ScriptPath = ResolveScriptFolder(ScriptsDirectory, Script.ID);
      if (!ScriptPath) {
        Failures.push(`Refusing to deploy ${Script.ID}: script ID escapes the scripts directory`);
        continue;
      }
      Logger.log(`Downloading SCRIPT: ${Script.ID}`);

      if (!fs.existsSync(ScriptPath)) {
        fs.mkdirSync(ScriptPath, { recursive: true });
      }

      const ScriptFiles = Array.isArray(Script.Files) ? Script.Files : [];
      for (const File of ScriptFiles) {
        const { Path, Type } = File;

        const FilePath = Internal.ResolveListedFile(ScriptPath, Path);
        if (!FilePath) {
          const Message = `Refusing to deploy ${Script.ID}/${Path}: path escapes the script directory`;
          Logger.error(Message);
          Failures.push(Message);
          continue;
        }

        if (Type === 'directory') {
          try {
            fs.mkdirSync(FilePath, { recursive: true });
            Logger.success(`Created Folder ${FilePath}`);
          } catch (Err) {
            const Message = `Failed to create folder ${Path} for ${Script.ID}: ${(Err as Error).message}`;
            Logger.error(Message);
            Failures.push(Message);
          }
        } else {
          const { Checksum } = File;
          let ShouldDownload = true;
          if (fs.existsSync(FilePath)) {
            const OldChecksum = await ChecksumFile(FilePath, (m) => Logger.debug(m));
            if (OldChecksum === Checksum) {
              ShouldDownload = false;
              Logger.success(`Checksum for file ${FilePath} matches, skipping`);
            } else {
              Logger.warn(`Checksum for file ${FilePath} does not match, downloading`);
            }
          } else {
            Logger.success(`File does not exist: ${Path}, downloading`);
          }
          if (ShouldDownload) {
            const fileUrl = `${Trust ? 'https' : 'http'}://${IP}:${Port}/${Script.ID}/${Path.replaceAll('\\', '/')}`;
            try {
              const response = await FetchScriptFile(fileUrl, Trust);
              if (!response.Ok) {
                const Message = `Failed to download ${Path} from ${fileUrl}: ${response.Status} ${response.StatusText}`;
                Logger.error(Message);
                Failures.push(Message);
                continue;
              }
              const Contents = response.Body;

              // Verify what actually arrived before it lands on disk, because
              // everything under the scripts directory is later handed to
              // spawn(). The checksum above only decides whether a file already
              // on disk is stale; without this check the downloaded bytes were
              // never compared to anything, so a truncated transfer or a
              // response from the wrong server was executed as-is.
              //
              // A manifest entry with no checksum is not treated as a failure:
              // the Server writes null when it could not hash the file, and
              // refusing those would turn a Server-side read error into a
              // client that cannot deploy at all. It is logged instead.
              if (Checksum) {
                const Actual = ChecksumBuffer(Contents);
                if (Actual !== Checksum) {
                  const Message = `Refusing to deploy ${Script.ID}/${Path}: checksum mismatch (expected ${Checksum}, got ${Actual})`;
                  Logger.error(Message);
                  Failures.push(Message);
                  continue;
                }
              } else {
                Logger.warn(
                  `No checksum published for ${Script.ID}/${Path}; writing unverified contents`
                );
              }

              Internal.WriteDeployedFile(FilePath, Contents);
              Logger.success(`Downloaded ${FilePath}`);
            } catch (Err) {
              const Message = `Failed to deploy ${Script.ID}/${Path}: ${(Err as Error).message}`;
              Logger.error(Message);
              Failures.push(Message);
            }
          }
        }
      }

      // What the server no longer lists for this script goes, so the folder
      // is the server's files and nothing else. Not when a file failed to
      // arrive: what is there may be all that still works.
      // Nor for a script the catalog lists no files for at all: that is a
      // catalog with something wrong with it, not a script with nothing in it.
      if (Failures.length === 0 && ScriptFiles.length > 0) {
        await Internal.RemoveUnlistedFiles(ScriptPath, ScriptFiles);
      }

      Logger.success(`Downloaded script ${Script.ID}`);
    }

    if (Failures.length > 0) {
      throw new Error(Failures.join('; '));
    }

    // Everything the server has is here now: what it no longer has goes. Only
    // for a catalog that really is one (an older server, or a call that went
    // wrong, hands over nothing at all rather than an empty list).
    if (Array.isArray(Scripts)) {
      await Internal.RemoveUnlistedScripts(ScriptsDirectory, Scripts);
    }

    Internal.LoadDeploymentState();
    LastAppliedDeploymentFingerprint = Internal.BuildDeploymentFingerprint(Scripts || []);
    Internal.PersistDeploymentState();
    BroadcastManager.emit('ScriptsUpdated', Manager.GetScripts());
  },
};

export const _internal = Internal;
