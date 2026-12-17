// Putting a script's files on disk and keeping its folder to them: fetching
// and checking each file the catalog lists, removing what it does not list, and
// the check made before a script is given administrator rights.
import fs from 'fs';
import path from 'path';

import type { ScriptCatalogWireEntry, ScriptFileEntry } from '@showtrak/protocol';
import type { ServerTrustState } from '@showtrak/protocol/client';
import { CreateLogger } from '../Logger';
import { Manager as AppDataManager } from '../AppData';
import { Manager as ServerTrust } from '../ServerTrust';
import { Manager as Elevation } from '../Elevation';
import { ChecksumBuffer, ChecksumFile } from '@showtrak/protocol/runtime';
import { NormalizeRelativePath, ResolveListedFile, ResolveScriptFolder } from './paths';
import { KillDirectChild } from './run';

const Logger = CreateLogger('ScriptManager');

// How long the administrator helper is given to remove a folder (RemoveTree).
const HELPER_REMOVE_TIMEOUT_MS = 30000;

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

// Write one deployed file. A script that ran as administrator may have
// rewritten one of its own files, which is then root's and cannot be opened
// for writing by this account; the folder is still this account's, so the
// file can be taken away and written afresh.
export function WriteDeployedFile(FilePath: string, Contents: Buffer): void {
  try {
    fs.writeFileSync(FilePath, Contents);
  } catch (Err) {
    const Code = (Err as NodeJS.ErrnoException).code;
    if (Code !== 'EACCES' && Code !== 'EPERM') throw Err;
    fs.rmSync(FilePath, { force: true });
    fs.writeFileSync(FilePath, Contents);
  }
}

/** The server a deploy fetches its files from (see DownloadScripts). */
export interface DeploySource {
  IP: string;
  Port: number;
  Trust: ServerTrustState | null;
}

// One of a script's files, as DownloadScripts deploys it: fetched unless the
// copy here already has the catalog's checksum, checked, then written. Answers
// why it could not be deployed (already logged), or null.
export async function DeployFile(
  Source: DeploySource,
  Script: ScriptCatalogWireEntry,
  File: ScriptFileEntry,
  FilePath: string
): Promise<string | null> {
  const { IP, Port, Trust } = Source;
  const { Path, Checksum } = File;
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
        return Message;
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
          return Message;
        }
      } else {
        Logger.warn(`No checksum published for ${Script.ID}/${Path}; writing unverified contents`);
      }

      WriteDeployedFile(FilePath, Contents);
      Logger.success(`Downloaded ${FilePath}`);
    } catch (Err) {
      const Message = `Failed to deploy ${Script.ID}/${Path}: ${(Err as Error).message}`;
      Logger.error(Message);
      return Message;
    }
  }
  return null;
}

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
export function FindUnlistedFiles(
  Folder: string,
  Files: ScriptCatalogWireEntry['Files']
): string[] {
  const Fold = (Name: string): string => (process.platform === 'linux' ? Name : Name.toLowerCase());
  // Every listed path, and every folder on the way to it.
  const Listed = new Set<string>();
  for (const File of Array.isArray(Files) ? Files : []) {
    if (!File || typeof File.Path !== 'string') continue;
    const Parts = NormalizeRelativePath(File.Path).split('/').filter(Boolean);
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
}

// Remove a file or a folder and everything in it, from under the scripts
// directory. A script that ran as administrator may have left a folder with
// files in it there: that folder is root's, and this account cannot empty
// it. When that is what stops the removal, and this client has the
// administrator helper, the helper is asked to remove it instead (macOS and
// Linux; on Windows what an elevated script writes into the profile stays
// this account's to delete). Throws when it is still there afterwards.
export async function RemoveTree(Target: string): Promise<void> {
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
  const Contained = ResolveInsideScriptsDirectory(Target);
  if (!Contained) throw Failure;
  Logger.log(`${Target} cannot be removed by this account; asking the administrator helper`);
  try {
    await RemoveThroughHelper(Contained);
  } catch (Err) {
    Logger.warn(`The administrator helper could not remove ${Target}: ${(Err as Error).message}`);
  }
  if (StillExists(Target)) throw Failure;
}

export function StillExists(Target: string): boolean {
  try {
    fs.lstatSync(Target);
    return true;
  } catch {
    return false;
  }
}

// Where `Target` really is, when that is strictly inside the scripts
// directory; null otherwise. The folder it is in is followed through any
// links, the last name is not: a link is removed as the link it is.
export function ResolveInsideScriptsDirectory(Target: string): string | null {
  try {
    const Root = fs.realpathSync.native(AppDataManager.GetScriptsDirectory());
    const Parent = fs.realpathSync.native(path.dirname(Target));
    const Real = path.join(Parent, path.basename(Target));
    if (Parent !== Root && !Parent.startsWith(Root + path.sep)) return null;
    return Real === Root ? null : Real;
  } catch {
    return null;
  }
}

export function RemoveThroughHelper(Target: string): Promise<void> {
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
      KillDirectChild(Child);
      Settle(new Error('it took too long'));
    }, HELPER_REMOVE_TIMEOUT_MS);
    Child.on('error', (Err: Error) => Settle(Err));
    Child.on('close', (ExitCode: number | null) =>
      Settle(ExitCode === 0 ? null : new Error(`rm ended with code ${String(ExitCode)}`))
    );
  });
}

// Take away what the catalog does not list for a script, so its folder holds
// the server's files and nothing else. Answers what could not be removed.
export async function RemoveUnlistedFiles(
  Folder: string,
  Files: ScriptCatalogWireEntry['Files']
): Promise<string[]> {
  const Left: string[] = [];
  for (const Extra of FindUnlistedFiles(Folder, Files)) {
    try {
      await RemoveTree(Extra);
      Logger.log(`Removed ${Extra}: not one of the script's files on the server`);
    } catch (Err) {
      Left.push(Extra);
      Logger.warn(
        `Could not remove ${Extra}, which is not one of the script's files on the server: ${(Err as Error).message}`
      );
    }
  }
  return Left;
}

// Take away the folders of scripts the server no longer has. `Scripts` is
// the whole catalog, and a script that is not in it cannot be run from
// anywhere, so its files are only something left lying about. Names are
// compared as the file system compares them. Answers what could not be
// removed.
export async function RemoveUnlistedScripts(
  ScriptsDirectory: string,
  Scripts: ScriptCatalogWireEntry[]
): Promise<string[]> {
  const Fold = (Name: string): string => (process.platform === 'linux' ? Name : Name.toLowerCase());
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
      await RemoveTree(Full);
      Logger.log(`Removed ${Full}: the server no longer has this script`);
    } catch (Err) {
      Left.push(Full);
      Logger.warn(
        `Could not remove ${Full}, a script the server no longer has: ${(Err as Error).message}`
      );
    }
  }
  return Left;
}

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
export async function VerifyDeployedFiles(
  Script: ScriptCatalogWireEntry,
  EntryPoint: string
): Promise<string | null> {
  const Stale =
    'This script is set to run as administrator, and its files on this client are not the ones the server has. Syncing them again did not put that right; the client log says which file.';
  const Folder = ResolveScriptFolder(Script.ID);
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
    const FilePath = ResolveListedFile(Folder, File.Path);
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
  const Extra = FindUnlistedFiles(Folder, Files);
  if (Extra.length > 0) {
    Logger.warn(`Not one of the script's files on the server: ${Extra.join(', ')}`);
    return Stale;
  }
  return null;
}
