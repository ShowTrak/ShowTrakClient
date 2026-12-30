// launchd's daemons and agents. `launchctl print` answers for a whole domain in a
// few milliseconds, to any account: every job that is loaded, its process, how it
// last ended, and which ones are switched off. The property lists say how a job
// starts, and which ones exist without being loaded.
//
// Almost nothing needs administrator rights: only a property list that nobody but
// root may read, whose job is not loaded. Its name is then not even known, and
// the file's own stands in for it.
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ClientService, ServiceScope, ServiceStartup } from '@showtrak/protocol';
import type { Result } from '../../types/client';
import { ControlJob, EndedInError } from './macos-control';
import { ParseBinaryPlist, ParsePlist, type PlistValue } from './plist';
import {
  ADMINISTRATOR_INTERVAL_MS,
  AsUnknown,
  RunCommand,
  ServiceKey,
  type RunAsAdministrator,
  type ServiceCollector,
  type ServiceReading,
} from './shared';

const LAUNCHCTL = '/bin/launchctl';
const PLUTIL = '/usr/bin/plutil';
/** An account without a desktop session is asked this often whether it has one now. */
const NO_USER_RETRY_MS = 60 * 1000;

/** One loaded job, as `launchctl print <domain>` lists it. */
export interface Job {
  Label: string;
  Pid: number | null;
  /** Null: never ended, or not by itself. */
  ExitCode: number | null;
}

export interface Domain {
  Jobs: Job[];
  /** Label to whether it was explicitly switched off (true) or on (false). */
  Disabled: Map<string, boolean>;
}

/**
 * Applications that happen to run, and programs launchd was told about while they
 * ran. Their labels carry a number of their own each time, and the applications
 * are reported as such (see ProcessMonitor).
 */
const NOT_A_SERVICE = /^(?:application|com\.apple\.xpc\.launchd\.(?:unmanaged|oneshot))\./;

/** The lines between `<tab>Name = {` and the `<tab>}` that closes it, or null. */
function Section(Lines: string[], Name: string): string[] | null {
  const Start = Lines.indexOf(`\t${Name} = {`);
  if (Start === -1) return null;
  const End = Lines.indexOf('\t}', Start);
  return End === -1 ? null : Lines.slice(Start + 1, End);
}

/** Throws when there is no list of services in it, rather than answering an empty one. */
export function ParseDomain(Output: string): Domain {
  const Lines = Output.split('\n');
  const Services = Section(Lines, 'services');
  if (!Services) throw new Error('launchctl did not list the services');
  const Jobs: Job[] = [];
  for (const Line of Services) {
    const Match = /^\s+(\d+)\s+(\S+)\s+(\S.*)$/.exec(Line);
    if (!Match) continue;
    const [, Pid, Status, Label] = Match as unknown as [string, string, string, string];
    if (NOT_A_SERVICE.test(Label)) continue;
    Jobs.push({
      Label,
      Pid: Number(Pid) || null,
      // "-" never ended, "(jt)" ended by the system to free memory.
      ExitCode: /^-?\d+$/.test(Status) ? Number(Status) : null,
    });
  }
  const Disabled = new Map<string, boolean>();
  for (const Line of Section(Lines, 'disabled services') ?? []) {
    const Match = /^\s*"(.+)" => (\w+)$/.exec(Line);
    // Older versions of macOS say true and false.
    if (Match) Disabled.set(Match[1]!, Match[2] === 'disabled' || Match[2] === 'true');
  }
  return { Jobs, Disabled };
}

/** What a property list says about its job. */
interface JobFile {
  Label: string;
  /** Null when that could not be read. */
  Startup: ServiceStartup | null;
  SwitchedOff: boolean;
  /** Meant for the signed-in desktop; one for the login window only is never loaded here. */
  ForDesktop: boolean;
}

export function ReadJobFile(Content: string | Buffer): JobFile | null {
  const Root: PlistValue | null =
    typeof Content === 'string'
      ? ParsePlist(Content)
      : (ParseBinaryPlist(Content) ?? ParsePlist(Content.toString('utf8')));
  if (!Root || typeof Root !== 'object' || Array.isArray(Root)) return null;
  if (typeof Root.Label !== 'string' || !Root.Label) return null;
  // `KeepAlive` is true, or the conditions under which it is kept alive.
  const Automatic = Root.RunAtLoad === true || (Root.KeepAlive ?? false) !== false;
  const Sessions = Root.LimitLoadToSessionType;
  return {
    Label: Root.Label,
    Startup: Automatic ? 'automatic' : 'manual',
    SwitchedOff: Root.Disabled === true,
    ForDesktop:
      Sessions === undefined || (Array.isArray(Sessions) ? Sessions : [Sessions]).includes('Aqua'),
  };
}

type FileContent = JobFile | 'hidden' | 'unusable';

interface Folder {
  Path: string;
  Scope: ServiceScope;
  /** Apple's own, on the sealed system volume: it only changes with a new macOS. */
  BuiltIn: boolean;
}

function DefaultFolders(): Folder[] {
  return [
    { Path: '/Library/LaunchDaemons', Scope: 'system', BuiltIn: false },
    { Path: '/Library/LaunchAgents', Scope: 'user', BuiltIn: false },
    { Path: path.join(os.homedir(), 'Library/LaunchAgents'), Scope: 'user', BuiltIn: false },
    { Path: '/System/Library/LaunchDaemons', Scope: 'system', BuiltIn: true },
    { Path: '/System/Library/LaunchAgents', Scope: 'user', BuiltIn: true },
  ];
}

let Folders = DefaultFolders();
/** Every property list read, by path, with what it was when it was read. */
let Files = new Map<string, { Stamp: string; Content: FileContent }>();
/** The files of the folders that never change, once they have been listed. */
let BuiltInFiles = new Map<string, string[]>();
/** The jobs of root's own property lists, by path and stamp, read as administrator. */
let AsAdministrator = new Map<string, FileContent>();
let LastUser: ClientService[] | null = null;
let UserFailedAt = -Infinity;

/** The job's name when its property list does not say: nearly always the file's. */
const NameOf = (File: string): string => path.basename(File, '.plist');

async function ReadFile(File: string): Promise<FileContent> {
  let Data: Buffer;
  try {
    Data = await fsp.readFile(File);
  } catch (Err) {
    const Code = (Err as NodeJS.ErrnoException).code;
    return Code === 'EACCES' || Code === 'EPERM' ? 'hidden' : 'unusable';
  }
  return ReadJobFile(Data) ?? 'unusable';
}

async function ListFolder({ Path, BuiltIn }: Folder): Promise<string[]> {
  const Known = BuiltIn ? BuiltInFiles.get(Path) : undefined;
  if (Known) return Known;
  const Names = await fsp.readdir(Path).catch((): string[] => []);
  const Found = Names.filter((Name) => Name.endsWith('.plist')).map((Name) => `${Path}/${Name}`);
  if (BuiltIn) BuiltInFiles.set(Path, Found);
  return Found;
}

interface KnownFile {
  Path: string;
  Folder: Folder;
  Content: FileContent;
}

/** Every property list there is, reading only the ones that are new or changed. */
async function ReadFiles(): Promise<KnownFile[]> {
  const Next: typeof Files = new Map();
  const Found: KnownFile[] = [];
  for (const Folder of Folders) {
    const Paths = await ListFolder(Folder);
    const Contents = await Promise.all(
      Paths.map(async (Path) => {
        const Known = Files.get(Path);
        if (Known && Folder.BuiltIn) return Known;
        const Stat = await fsp.stat(Path).catch(() => null);
        if (!Stat) return null;
        const Stamp = `${Stat.mtimeMs} ${Stat.ctimeMs} ${Stat.size}`;
        if (Known?.Stamp === Stamp) return Known;
        return { Stamp, Content: await ReadFile(Path) };
      })
    );
    Contents.forEach((Entry, Index) => {
      if (!Entry) return;
      const Path = Paths[Index]!;
      Next.set(Path, Entry);
      const Content =
        Entry.Content === 'hidden'
          ? (AsAdministrator.get(`${Path} ${Entry.Stamp}`) ?? 'hidden')
          : Entry.Content;
      Found.push({ Path, Folder, Content });
    });
  }
  Files = Next;
  return Found;
}

/** The property list of each job in a domain, by label. */
function FilesByLabel(Scope: ServiceScope, Known: KnownFile[]): Map<string, KnownFile> {
  const Found = new Map<string, KnownFile>();
  for (const File of Known) {
    if (File.Folder.Scope !== Scope || File.Content === 'unusable') continue;
    const Label = typeof File.Content === 'object' ? File.Content.Label : NameOf(File.Path);
    if (!Found.has(Label)) Found.set(Label, File);
  }
  return Found;
}

/** One domain's services: what is loaded, and what could be. */
function Combine(Scope: ServiceScope, { Jobs, Disabled }: Domain, Known: KnownFile[]) {
  const Found = new Map<string, ClientService>();
  const Loaded = new Map(Jobs.map((Job) => [Job.Label, Job]));
  const ByLabel = FilesByLabel(Scope, Known);
  for (const Label of new Set([...Loaded.keys(), ...ByLabel.keys()])) {
    const Job = Loaded.get(Label);
    const File = ByLabel.get(Label);
    const Content = typeof File?.Content === 'object' ? File.Content : null;
    if (!Job && Content && Scope === 'user' && !Content.ForDesktop) continue;
    const Off = Disabled.get(Label) ?? Content?.SwitchedOff ?? false;
    const Failed = !!Job && EndedInError(Job);
    const Unread = !Job && File?.Content === 'hidden';
    const Service: ClientService = {
      Name: Label,
      Scope,
      DisplayName: null,
      State: Unread ? 'unknown' : Job?.Pid ? 'running' : Failed ? 'failed' : 'stopped',
      Startup: Off ? 'disabled' : (Content?.Startup ?? null),
      Pid: Job?.Pid ?? null,
      // A running job still shows how an earlier run of it ended.
      ExitCode: Job?.Pid ? null : (Job?.ExitCode ?? null),
      ...((File ? File.Folder.BuiltIn : Label.startsWith('com.apple.')) && { BuiltIn: true }),
      ...(Unread ? { NeedsAdministrator: true } : {}),
    };
    Found.set(ServiceKey(Service), Service);
  }
  return [...Found.values()];
}

async function ReadDomain(Name: string): Promise<Result<Domain>> {
  const [Failed, Output] = await RunCommand(LAUNCHCTL, ['print', Name]);
  if (Output === null) return [Failed, null];
  try {
    return [null, ParseDomain(Output)];
  } catch (Err) {
    return [Err, null];
  }
}

/** Nobody signed in at the desktop as this account: it has no services of its own. */
async function ReadUserDomain(): Promise<Domain | null> {
  const Uid = process.getuid?.() ?? 0;
  if (Uid === 0) return null;
  if (!LastUser && Date.now() - UserFailedAt < NO_USER_RETRY_MS) return null;
  const [, Read] = await ReadDomain(`gui/${Uid}`);
  if (!Read) UserFailedAt = Date.now();
  return Read;
}

/** Prints each file named to it as XML, after a line with its name. */
const PRINT_FILES = `for F in "$@"; do printf '\\n%s\\n' "showtrak-file:$F"; ${PLUTIL} -convert xml1 -o - "$F"; done; exit 0`;

export const Collector: ServiceCollector = {
  Backend: 'launchd',

  IsSupported: () => Promise.resolve(true),

  async Collect(): Promise<Result<ServiceReading>> {
    const [[Failed, System], Own, Known] = await Promise.all([
      ReadDomain('system'),
      ReadUserDomain(),
      ReadFiles(),
    ]);
    if (!System) return [Failed, null];
    if (Own) LastUser = Combine('user', Own, Known);
    const Services = [
      ...Combine('system', System, Known),
      ...(Own ? LastUser! : AsUnknown(LastUser ?? [])),
    ];
    const Unread = Services.some((Service) => Service.NeedsAdministrator);
    return [
      null,
      {
        Services,
        Hidden: Unread || AsAdministrator.size > 0,
        AdministratorEveryMs: Unread ? ADMINISTRATOR_INTERVAL_MS : null,
      },
    ];
  },

  // Once for each version of a file: what the job does is readable without.
  async ReadAsAdministrator(Run: RunAsAdministrator): Promise<unknown> {
    const Hidden = [...Files].filter(([, File]) => File.Content === 'hidden');
    const [Failed, Output] = await Run('/bin/sh', [
      '-c',
      PRINT_FILES,
      'sh',
      ...Hidden.map(([Path]) => Path),
    ]);
    if (Output === null) return Failed;
    const Texts = new Map(
      Output.split('\nshowtrak-file:').map((Part) => {
        const End = Part.indexOf('\n');
        return [Part.slice(0, End), Part.slice(End + 1)];
      })
    );
    AsAdministrator = new Map(
      Hidden.map(([Path, { Stamp }]) => {
        const Text = Texts.get(Path) ?? '';
        // No property list came back: the file was not read, so it stays listed as such.
        const Unread = Text.includes('<plist') ? 'unusable' : 'hidden';
        return [`${Path} ${Stamp}`, ReadJobFile(Text) ?? Unread];
      })
    );
    return null;
  },

  // Not forgotten: what a file said when it was read stays true until it changes.
  ForgetAdministrator(): void {},

  async Control(Service, Action, Run): Promise<string | null> {
    const Domain = Service.Scope === 'system' ? 'system' : `gui/${process.getuid?.() ?? 0}`;
    const File = FilesByLabel(Service.Scope, await ReadFiles()).get(Service.Name);
    return ControlJob({
      Label: Service.Name,
      Domain,
      File: File?.Path ?? null,
      Action,
      Run: (Args) => Run(LAUNCHCTL, Args),
      Look: async () => {
        const [Failed, Read] = await ReadDomain(Domain);
        if (!Read) throw Failed;
        return Read.Jobs.find((Job) => Job.Label === Service.Name) ?? null;
      },
    });
  },
};

export const _internal = {
  /** Test seam: remember nothing, and look in other folders. */
  Reset(Override: Folder[] = DefaultFolders()): void {
    Folders = Override;
    Files = new Map();
    BuiltInFiles = new Map();
    AsAdministrator = new Map();
    LastUser = null;
    UserFailedAt = -Infinity;
  },
};
