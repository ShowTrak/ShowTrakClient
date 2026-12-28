import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import type {
  ScriptCatalogWireEntry,
  ScriptFileEntry,
  VariableEnvironment,
} from '@showtrak/protocol';
import type { ScriptDeploymentState } from '@showtrak/protocol/client';
import type { TrayScriptEntry } from '../../types/client';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as AppDataManager } from '../AppData';
import { Manager as VariableStore } from '../Variables';
import { Manager as Elevation } from '../Elevation';
import type { ServerTrustState } from '@showtrak/protocol/client';
import { ErrorMessage, type Unverified } from '../Utils';
import { ResolveScriptFolder as ResolveScriptFolderIn } from '@showtrak/protocol/runtime';
import { IsRecord, ParseArgumentString } from '@showtrak/protocol/common';
// The module is split by concern: where a script's files are and how it is
// started (./paths), running one (./run) and deploying its files (./deploy).
// The catalog, the deployment state and the run as administrator decision stay
// here with the state they read.
import {
  GetPlatformPreference,
  GetScriptLaunchState,
  IsSafeRelativeSegment,
  NormalizeRelativePath,
  ResolveContained,
  ResolveLauncher,
  ResolveListedFile,
  ResolvePlatformArguments,
  ResolvePlatformScript,
  ResolveScriptFolder,
} from './paths';
import {
  CompileConsoleFilter,
  CompileConsoleStrip,
  FormatTimeout,
  KillDirectChild,
  ResolveTimeoutMs,
  RunningScripts,
  RunScriptFile,
  RUNNING_PROGRESS,
  TailText,
  type OutputReporter,
  type ProgressReporter,
} from './run';
import {
  DeployFile,
  FindUnlistedFiles,
  MergeRecords,
  RecordFiles,
  RemoveDroppedFiles,
  RemoveThroughHelper,
  RemoveTree,
  RemoveUnlistedFiles,
  RemoveUnlistedScripts,
  RemoveUnwritableFolders,
  ResolveInsideScriptsDirectory,
  StillExists,
  VerifyDeployedFiles,
  WriteDeployedFile,
  type DeployedRecord,
} from './deploy';

export type { OutputReporter, ProgressReporter };

const Logger = CreateLogger('ScriptManager');

// How long fetching the scripts again may take before a run the server asked for
// is given up. The server waits 45 seconds longer than the script's Timeout for a
// run as administrator, and then tells the operator it failed: started after that,
// it would run with nobody expecting it, and again if they had asked once more.
// What is left of the 45 is for the helper to start.
const RESYNC_LIMIT_MS = 35000;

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
// Syncs run one at a time, in the order they were asked for: side by side, the one
// with the older catalog could finish last and remove what the newer one brought.
let LastSync: Promise<void> = Promise.resolve();
// The newest catalog asked for, and how its sync ends. An older sync stops where it
// is and leaves the rest, and its answer, to that one.
let LatestCatalog = 0;
let LatestOutcome: Promise<void> = Promise.resolve();
let LastAppliedDeploymentFingerprint: string | null = null;
// What this client itself put in each script's folder, by script ID: the only
// things a deploy may take out of it again, unless the script runs as
// administrator (see RemoveDroppedFiles).
const DeployedFiles = new Map<string, DeployedRecord>();
let DeploymentStateLoaded = false;

/**
 * ScriptDeploymentState.json. A file without `DeployedFiles` (written before
 * 3.32.0) reads as nothing recorded, so nothing is taken away on the word of it.
 */
type StoredDeploymentState = ScriptDeploymentState & {
  DeployedFiles?: Record<string, Record<string, string | null>>;
};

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
      const State: Unverified<StoredDeploymentState> = IsRecord(Parsed) ? Parsed : {};
      const Stored = State.LastAppliedDeploymentFingerprint;
      LastAppliedDeploymentFingerprint = typeof Stored === 'string' ? Stored : null;
      const Recorded = IsRecord(State.DeployedFiles) ? State.DeployedFiles : {};
      for (const [ID, Names] of Object.entries(Recorded)) {
        if (!IsRecord(Names) || Array.isArray(Names)) continue;
        DeployedFiles.set(
          ID,
          new Map(
            Object.entries(Names).map(([Name, Checksum]) => [
              Name,
              typeof Checksum === 'string' ? Checksum : null,
            ])
          )
        );
      }
    } catch (Err) {
      Logger.warn(`Failed to load script deployment state: ${(Err as Error).message}`);
      LastAppliedDeploymentFingerprint = null;
    }
  },

  PersistDeploymentState(): void {
    const StatePath = Internal.GetDeploymentStatePath();
    const State: StoredDeploymentState = {
      LastAppliedDeploymentFingerprint,
      UpdatedAt: Date.now(),
      DeployedFiles: Object.fromEntries(
        [...DeployedFiles].map(([ID, Record]) => [ID, Object.fromEntries(Record)])
      ),
    };
    try {
      fs.writeFileSync(StatePath, JSON.stringify(State, null, 2));
    } catch (Err) {
      Logger.warn(`Failed to persist script deployment state: ${(Err as Error).message}`);
    }
  },

  GetPlatformPreference,
  NormalizeRelativePath,
  IsSafeRelativeSegment,
  ResolveContained,
  ResolveListedFile,
  ResolveScriptFolder,
  ResolvePlatformScript,
  ResolvePlatformArguments,
  GetScriptLaunchState,
  ResolveLauncher,
  CompileConsoleFilter,
  CompileConsoleStrip,
  ResolveTimeoutMs,
  FormatTimeout,
  TailText,
  KillDirectChild,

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

  WriteDeployedFile,
  FindUnlistedFiles,
  RemoveTree,
  StillExists,
  ResolveInsideScriptsDirectory,
  RemoveThroughHelper,
  RemoveDroppedFiles,
  RemoveUnlistedFiles,
  RemoveUnlistedScripts,
  VerifyDeployedFiles,
  RunScriptFile,

  // What the server no longer lists for a script goes from its folder. Not
  // when one of its files failed to arrive (`Complete`): what is there may be all that
  // still works. Nor for a script the catalog lists no files for at all: that
  // is a catalog with something wrong with it, not a script with nothing in it.
  //
  // For a script that runs as administrator that is everything the server
  // does not list; for any other, only what this client had put there itself.
  //
  // `Arrived` is what is here now as the server has it. A file that did not
  // arrive is not recorded: one of that name may be the script's own.
  async TidyScriptFolder(
    Script: ScriptCatalogWireEntry,
    ScriptPath: string,
    Arrived: ScriptFileEntry[],
    Complete: boolean
  ): Promise<void> {
    const Files = Array.isArray(Script.Files) ? Script.Files : [];
    let Left: DeployedRecord = DeployedFiles.get(Script.ID) || new Map<string, string | null>();
    if (Complete && Files.length > 0) {
      if (Script.Elevated === true) await Internal.RemoveUnlistedFiles(ScriptPath, Files);
      Left = await Internal.RemoveDroppedFiles(ScriptPath, Files, Left);
    }
    DeployedFiles.set(Script.ID, MergeRecords(Left, RecordFiles(Arrived)));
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
          const Began = performance.now();
          try {
            await ResyncScripts();
          } catch (Err) {
            Logger.warn(`Syncing scripts again failed: ${ErrorMessage(Err, 'no reason given')}`);
          }
          if (
            typeof Options.Elevated === 'boolean' &&
            performance.now() - Began > RESYNC_LIMIT_MS
          ) {
            Logger.warn(`${Script.Name}: syncing took too long for this run; not starting it`);
            return [
              'The files of this script had to be synced first, and that took too long. It was not run. Run it again.',
              false,
            ];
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
        // Checking the files takes a moment, and the connection may have gone in it.
        [Refusal] = Internal.ResolveElevation(Script, Options);
        if (Refusal) {
          Logger.error(`Script will not be run as administrator: ${Refusal}`);
          return [Refusal, false];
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

  /**
   * Run a script nobody asked for from the server: from the tray, or on launch.
   * `Started` is false when it never ran: refused (it runs as administrator and
   * may not here, say), or its process could not be started. Whoever asked is
   * told that; how a script that did run ended is in the log.
   */
  async RunHere(
    Origin: 'tray' | 'launch',
    ScriptID: string
  ): Promise<{ Error: string | null; Started: boolean }> {
    let Started = false;
    const [Err, Success] = await Manager.Execute(Origin, ScriptID, (Progress) => {
      if (Progress >= RUNNING_PROGRESS) Started = true;
    });
    return { Error: Success ? null : Err || 'Failed to run script.', Started };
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
    DeployedFiles.clear();
    Internal.PersistDeploymentState();
    BroadcastManager.emit('ScriptsUpdated', Manager.GetScripts());
    return;
  },

  DownloadScripts(
    IP: string,
    Port: number,
    Scripts: ScriptCatalogWireEntry[] | null | undefined,
    // The pinned server, when the connection that asked for this is encrypted:
    // the files are then fetched over TLS and held to the same certificate.
    Options: { Trust?: ServerTrustState | null } = {}
  ): Promise<void> {
    // An answer that is not a catalog replaces nothing: the sync under way
    // still finishes.
    const IsCatalog = Array.isArray(Scripts);
    if (IsCatalog) LatestCatalog += 1;
    const Catalog = LatestCatalog;
    const Replaced = (): boolean => Catalog !== LatestCatalog;
    // One asked for on a plain connection does not go on once a catalog has come
    // over an encrypted one: nothing on the network may change what that vouches for.
    const WasTrusted = CatalogTrusted;
    const Outdone = (): boolean => !Options.Trust && !WasTrusted && CatalogTrusted;
    const Superseded = (): boolean => Replaced() || Outdone();
    const Sync = LastSync.then(async () => {
      if (!Superseded()) await Manager.SyncScripts(IP, Port, Scripts, Options, Superseded);
      if (Outdone())
        throw new Error(
          'the unencrypted connection this was asked for on has been left for an encrypted one'
        );
    });
    LastSync = Sync.catch(() => {});
    const Outcome = LastSync.then(() => (Replaced() ? LatestOutcome : Sync));
    if (IsCatalog) LatestOutcome = Outcome;
    return Outcome;
  },

  async SyncScripts(
    IP: string,
    Port: number,
    Scripts: ScriptCatalogWireEntry[] | null | undefined,
    Options: { Trust?: ServerTrustState | null } = {},
    Superseded: () => boolean = () => false
  ): Promise<void> {
    const Trust = Options.Trust || null;
    ScriptCache = Scripts || [];
    CatalogTrusted = Trust !== null;
    Internal.LoadDeploymentState();

    Logger.log(`Updating scripts from server ${IP}:${Port}`);

    const ScriptsDirectory = AppDataManager.GetScriptsDirectory();
    const Failures: string[] = [];
    const Source = {
      IP,
      Port,
      Trust,
      StillWanted: () => Trust !== null || !CatalogTrusted,
      Superseded,
    };

    for (const Script of Scripts || []) {
      const FailuresBefore = Failures.length;
      if (!Script || !Script.ID) {
        Failures.push('Invalid command JSON (Script.json): missing script ID');
        continue;
      }
      if (Script.isValid === false) {
        const ParseError = Script.ParseError ? ` (${Script.ParseError})` : '';
        Failures.push(`Invalid command JSON (Script.json) for ${Script.ID}${ParseError}`);
        continue;
      }

      const ScriptPath = ResolveScriptFolderIn(ScriptsDirectory, Script.ID);
      if (!ScriptPath) {
        Failures.push(`Refusing to deploy ${Script.ID}: script ID escapes the scripts directory`);
        continue;
      }
      Logger.log(`Downloading SCRIPT: ${Script.ID}`);

      if (!fs.existsSync(ScriptPath)) {
        fs.mkdirSync(ScriptPath, { recursive: true });
      }

      const ScriptFiles = Array.isArray(Script.Files) ? Script.Files : [];
      if (Script.Elevated === true && Source.StillWanted()) {
        await RemoveUnwritableFolders(ScriptPath, ScriptFiles);
      }
      const Arrived: ScriptFileEntry[] = [];
      for (const File of ScriptFiles) {
        if (Superseded()) break;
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
            Arrived.push(File);
            Logger.success(`Created Folder ${FilePath}`);
          } catch (Err) {
            const Message = `Failed to create folder ${Path} for ${Script.ID}: ${(Err as Error).message}`;
            Logger.error(Message);
            Failures.push(Message);
          }
        } else {
          const Failure = await DeployFile(Source, Script, File, FilePath);
          if (Failure) Failures.push(Failure);
          else Arrived.push(File);
        }
      }

      const Complete = Failures.length === FailuresBefore && !Superseded();
      await Internal.TidyScriptFolder(Script, ScriptPath, Arrived, Complete);
      if (Superseded()) {
        Logger.log('The server sent a newer script catalog; going on with that one');
        Internal.PersistDeploymentState();
        return;
      }

      Logger.success(`Downloaded script ${Script.ID}`);
    }

    if (Failures.length > 0) {
      Internal.PersistDeploymentState();
      throw new Error(Failures.join('; '));
    }

    // Everything the server has is here now: what it no longer has goes. Only
    // for a catalog that really is one (an older server, or a call that went
    // wrong, hands over nothing at all rather than an empty list).
    if (Array.isArray(Scripts)) {
      await Internal.RemoveUnlistedScripts(ScriptsDirectory, Scripts);
      const Kept = new Set(Scripts.map((Script) => Script.ID));
      for (const ID of DeployedFiles.keys()) if (!Kept.has(ID)) DeployedFiles.delete(ID);
    }

    LastAppliedDeploymentFingerprint = Internal.BuildDeploymentFingerprint(Scripts || []);
    Internal.PersistDeploymentState();
    BroadcastManager.emit('ScriptsUpdated', Manager.GetScripts());
  },
};

export const _internal = Internal;
