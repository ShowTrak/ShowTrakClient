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

// How long a download may go without receiving anything once a newer deployment
// is waiting for it. When a cable was pulled, the connection of a download never
// says so, and by itself it is only given up after one to five minutes.
const STALLED_MS = 3000;

/**
 * GET one script file from the server: over TLS held to the pinned certificate
 * when there is one, with fetch() over plain HTTP otherwise.
 */
async function FetchScriptFile(
  Url: string,
  Trust: ServerTrustState | null,
  Superseded: () => boolean
): Promise<{ Ok: boolean; Status: number; StatusText: string; Body: Buffer }> {
  // A download that is still going is left to finish, whatever waits for it.
  const Abort = new AbortController();
  let LastData = performance.now();
  const Arrived = (): void => {
    LastData = performance.now();
  };
  const Watch = setInterval(() => {
    if (Superseded() && performance.now() - LastData >= STALLED_MS) Abort.abort();
  }, 250);
  try {
    if (Trust) {
      const Response = await ServerTrust.Download(Url, Trust, {
        Signal: Abort.signal,
        OnData: Arrived,
      });
      return { Ok: Response.Status >= 200 && Response.Status < 300, ...Response };
    }
    const Response = await fetch(Url, { signal: Abort.signal });
    const Chunks: Uint8Array[] = [];
    // Not read when the request failed: the caller reports the status instead.
    if (Response.ok && Response.body) {
      for await (const Chunk of Response.body as AsyncIterable<Uint8Array>) {
        Arrived();
        Chunks.push(Chunk);
      }
    }
    return {
      Ok: Response.ok,
      Status: Response.status,
      StatusText: Response.statusText,
      Body: Buffer.concat(Chunks),
    };
  } finally {
    clearInterval(Watch);
  }
}

// Write one deployed file: beside the scripts first, flushed to the disk, and then
// renamed into place, so that a full disk or a power cut never leaves half a file
// where a script is run from. There is one such file at a time, and one left behind
// goes with whatever else is not a script (RemoveUnlistedScripts).
//
// Where renaming is not possible the file is written in place, as it always was: on
// Windows when another program has the old one open, and in a folder that is
// root's. A script that ran as administrator may also have rewritten one of its own
// files, which is then root's; that one is taken away and written afresh.
export function WriteDeployedFile(FilePath: string, Contents: Buffer): void {
  const Incoming = path.join(AppDataManager.GetScriptsDirectory(), '.incoming');
  const Denied = (Err: unknown): boolean =>
    ['EACCES', 'EPERM', 'EBUSY', 'EXDEV'].includes((Err as NodeJS.ErrnoException).code || '');
  try {
    fs.writeFileSync(Incoming, Contents, { flush: true });
    // What the old file's owner may do with it, start it for one, the new one keeps.
    const Old = fs.statSync(FilePath, { throwIfNoEntry: false });
    if (Old && process.platform !== 'win32') fs.chmodSync(Incoming, Old.mode & 0o777);
    fs.renameSync(Incoming, FilePath);
    return;
  } catch (Err) {
    fs.rmSync(Incoming, { force: true });
    if (!Denied(Err)) throw Err;
  }
  try {
    fs.writeFileSync(FilePath, Contents);
  } catch (Err) {
    if (!Denied(Err)) throw Err;
    fs.rmSync(FilePath, { force: true });
    fs.writeFileSync(FilePath, Contents);
  }
}

// Take away what is where a listed file or folder belongs when it is the other of
// the two: the script had a file `data` and now has a folder `data`, or the other
// way round. A file gives way as it does to a new version of itself. Of a folder
// only what this client put in it goes (see RemoveDroppedFiles), or all of it for a
// script that runs as administrator. Throws when something else is in it.
async function MakeWay(
  Script: ScriptCatalogWireEntry,
  File: ScriptFileEntry,
  FilePath: string,
  Deployed: DeployedRecord
): Promise<void> {
  const Found = fs.statSync(FilePath, { throwIfNoEntry: false });
  const IsFolder = File.Type === 'directory';
  if (!Found || Found.isDirectory() === IsFolder) return;
  if (IsFolder || Script.Elevated === true) return RemoveTree(FilePath);
  const Folder = ResolveScriptFolder(Script.ID);
  const Inside = FoldName(`${NormalizeRelativePath(File.Path)}/`);
  const Ours = [...Deployed].filter(([Name]) => FoldName(Name).startsWith(Inside));
  if (Folder) await RemoveDroppedFiles(Folder, Script.Files, new Map(Ours));
  try {
    fs.rmdirSync(FilePath);
  } catch {
    throw new Error(
      'a folder of that name is there, with files in it that this client did not put there'
    );
  }
}

/** The server a deploy fetches its files from (see DownloadScripts). */
export interface DeploySource {
  IP: string;
  Port: number;
  Trust: ServerTrustState | null;
  /** False once a catalog has come over an encrypted connection and this one did not. */
  StillWanted: () => boolean;
  /** Whether a newer catalog has taken this one's place. */
  Superseded: () => boolean;
  /** Called right before anything of this script on the disk is changed. */
  Changing: (ScriptID: string) => void;
}

// A listed path as it goes into a URL. A `#`, `?` or `%` in a file name means
// something else there, and the server would be asked for another file.
function EncodePath(Path: string): string {
  return Path.replaceAll('\\', '/').split('/').map(encodeURIComponent).join('/');
}

// One of a script's folders, as DownloadScripts deploys it. Answers why it could not
// be made (already logged), or null.
export async function DeployFolder(
  Source: DeploySource,
  Script: ScriptCatalogWireEntry,
  File: ScriptFileEntry,
  FilePath: string,
  Deployed: DeployedRecord
): Promise<string | null> {
  try {
    if (fs.statSync(FilePath, { throwIfNoEntry: false })?.isDirectory()) return null;
    Source.Changing(Script.ID);
    await MakeWay(Script, File, FilePath, Deployed);
    fs.mkdirSync(FilePath, { recursive: true });
    Logger.success(`Created Folder ${FilePath}`);
    return null;
  } catch (Err) {
    const Message = `Failed to create folder ${File.Path} for ${Script.ID}: ${WhyNot(Err)}`;
    Logger.error(Message);
    return Message;
  }
}

// What an error on the way to the disk says to the operator.
export function WhyNot(Err: unknown): string {
  const { code, message } = Err as NodeJS.ErrnoException;
  return code === 'ENOSPC' ? 'the disk of this client is full' : message;
}

// One of a script's files, as DownloadScripts deploys it: fetched unless the
// copy here already has the catalog's checksum, checked, then written. Answers
// why it could not be deployed (already logged), or null.
export async function DeployFile(
  Source: DeploySource,
  Script: ScriptCatalogWireEntry,
  File: ScriptFileEntry,
  FilePath: string,
  Deployed: DeployedRecord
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
    const fileUrl = `${Trust ? 'https' : 'http'}://${IP}:${Port}/${Script.ID}/${EncodePath(Path)}`;
    try {
      const response = await FetchScriptFile(fileUrl, Trust, Source.Superseded);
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

      // Fetching took a while. On an unencrypted connection anybody on the network
      // can make it take as long as they like: by now the files here may be the
      // ones a script is about to be run as administrator from.
      if (!Source.StillWanted()) {
        return `Not deploying ${Script.ID}/${Path}: it came over the unencrypted connection this client has since left`;
      }
      Source.Changing(Script.ID);
      await MakeWay(Script, File, FilePath, Deployed);
      WriteDeployedFile(FilePath, Contents);
      Logger.success(`Downloaded ${FilePath}`);
    } catch (Err) {
      const Message = `Failed to deploy ${Script.ID}/${Path}: ${WhyNot(Err)}`;
      Logger.error(Message);
      return Message;
    }
  }
  return null;
}

// Names are compared as the file system compares them: `Run.bat` is `run.bat` on
// Windows and macOS, and on macOS an accented letter is the same whether it is
// written as one character or as a letter and an accent.
function FoldName(Name: string): string {
  if (process.platform === 'linux') return Name;
  return (process.platform === 'darwin' ? Name.normalize('NFC') : Name).toLowerCase();
}

/**
 * What this client put in a script's folder: relative paths as the catalog spells
 * them, each with the checksum it had. Null for a folder, and for a file the server
 * gave no checksum for.
 */
export type DeployedRecord = Map<string, string | null>;

// The record of these files having arrived: each of them, and every folder on the
// way to it.
export function RecordFiles(Files: ScriptCatalogWireEntry['Files']): DeployedRecord {
  const Names = new Map<string, string>();
  const Record: DeployedRecord = new Map();
  for (const File of Array.isArray(Files) ? Files : []) {
    if (!File || typeof File.Path !== 'string') continue;
    const Parts = NormalizeRelativePath(File.Path).split('/').filter(Boolean);
    for (let Depth = 1; Depth <= Parts.length; Depth += 1) {
      const Name = Parts.slice(0, Depth).join('/');
      if (!Names.has(FoldName(Name))) Names.set(FoldName(Name), Name);
      const IsFile = Depth === Parts.length && File.Type !== 'directory';
      Record.set(Names.get(FoldName(Name)) ?? Name, (IsFile && File.Checksum) || null);
    }
  }
  return Record;
}

// Every path a script's catalog entry lists, as they are compared (FoldName).
function ListedNames(Files: ScriptCatalogWireEntry['Files']): Set<string> {
  return new Set([...RecordFiles(Files).keys()].map(FoldName));
}

// `Older` with `Newer` over it, a name that is only spelt differently being one.
export function MergeRecords(Older: DeployedRecord, Newer: DeployedRecord): DeployedRecord {
  const Known = new Set([...Newer.keys()].map(FoldName));
  return new Map([...[...Older].filter(([Name]) => !Known.has(FoldName(Name))), ...Newer]);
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
// A link is looked at as the link it is and never followed.
export function FindUnlistedFiles(
  Folder: string,
  Files: ScriptCatalogWireEntry['Files']
): string[] {
  const Listed = ListedNames(Files);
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
      if (!Listed.has(FoldName(Name))) Unlisted.push(Full);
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

// Take away the listed folders this account cannot write to, before a script's
// files are put in place: one that ran as administrator may have made such a
// folder again, and it is then root's. Outermost first, so what was in it is
// fetched again with it. Not on Windows, where such a folder stays this account's.
// One that cannot be removed is left for the deploy to report.
export async function RemoveUnwritableFolders(
  Folder: string,
  Files: ScriptCatalogWireEntry['Files']
): Promise<void> {
  if (process.platform === 'win32') return;
  for (const Name of RecordFiles(Files).keys()) {
    const Full = ResolveListedFile(Folder, Name);
    try {
      if (!Full || !fs.lstatSync(Full).isDirectory()) continue;
      fs.accessSync(Full, fs.constants.W_OK | fs.constants.X_OK);
    } catch (Err) {
      if (!Full || (Err as NodeJS.ErrnoException).code !== 'EACCES') continue;
      try {
        await RemoveTree(Full);
        Logger.log(`Removed ${Full}: this account cannot write to it`);
      } catch (RemoveErr) {
        Logger.warn(`Could not remove ${Full}: ${(RemoveErr as Error).message}`);
      }
    }
  }
}

// Take away what the catalog does not list for a script, so its folder holds
// the server's files and nothing else. Answers what could not be removed.
//
// For a script that runs as administrator: what lies beside it is then run
// with those rights (FindUnlistedFiles). For any other, see RemoveDroppedFiles.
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

// The same for a script that does not run as administrator, and only for what
// this client itself put there: `Deployed` is what it recorded the last time, and
// a file in it that the catalog no longer lists was dropped from the script on the
// server. Anything else in the folder is the script's own - its log, its settings,
// what it keeps between runs - or somebody put it there on purpose, and it stays,
// as it does in every release before 3.32.0. So does a file that was changed after
// it was put there: a script may ship its settings and then write to them. A folder
// goes only once it is empty. Answers what could not be removed.
export async function RemoveDroppedFiles(
  Folder: string,
  Files: ScriptCatalogWireEntry['Files'],
  Deployed: DeployedRecord
): Promise<DeployedRecord> {
  const Listed = ListedNames(Files);
  const Left: DeployedRecord = new Map();
  // Deepest first, so a folder is looked at after what was in it.
  const Depth = (Name: string): number => Name.split('/').length;
  const Dropped = [...Deployed]
    .filter(([Name]) => !Listed.has(FoldName(Name)))
    .sort(([A], [B]) => Depth(B) - Depth(A));
  for (const [Name, Checksum] of Dropped) {
    // Inside the scripts directory by where it really is: a folder on the way
    // may have been replaced by a link.
    const Named = ResolveListedFile(Folder, Name);
    const Full = Named && ResolveInsideScriptsDirectory(Named);
    if (!Full) continue;
    try {
      const Found = fs.lstatSync(Full);
      if (Found.isDirectory()) fs.rmdirSync(Full);
      else if (Found.isFile() && Checksum && (await ChecksumFile(Full)) === Checksum) {
        fs.rmSync(Full);
      } else {
        Logger.log(`Kept ${Full}: no longer on the server, but not as it was deployed either`);
        continue;
      }
      Logger.log(`Removed ${Full}: no longer one of the script's files on the server`);
    } catch (Err) {
      // Gone already, or a folder with something of the script's own in it.
      const Code = (Err as NodeJS.ErrnoException).code || '';
      if (['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes(Code)) continue;
      Left.set(Name, Checksum);
      Logger.warn(
        `Could not remove ${Full}, which is no longer one of the script's files on the server: ${(Err as Error).message}`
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
  const Listed = new Set<string>();
  for (const Script of Scripts) {
    if (Script && typeof Script.ID === 'string') Listed.add(FoldName(Script.ID.trim()));
  }
  let Entries: string[];
  try {
    Entries = fs.readdirSync(ScriptsDirectory);
  } catch {
    return [];
  }
  const Left: string[] = [];
  for (const Name of Entries) {
    if (Listed.has(FoldName(Name))) continue;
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
