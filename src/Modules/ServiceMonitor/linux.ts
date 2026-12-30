// systemd's services, the machine's and the signed-in account's. All of it is
// readable by any account.
//
// Three commands, because they cost very different amounts (systemd 259, 160
// services): `list-units`, a few milliseconds and everything that moves, runs
// every poll; `show`, 80 ms, has the process and the exit code, and is asked for
// the units whose state just changed; `list-unit-files`, 340 ms of the system's own
// time, says how each starts and runs when a unit folder changed. The two slow
// ones are repeated for everything every few minutes.
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ClientService, ServiceScope, ServiceStartup, ServiceState } from '@showtrak/protocol';
import type { Result } from '../../types/client';
import { ControlUnit } from './linux-control';
import { AsUnknown, RunCommand, type ServiceCollector, type ServiceReading } from './shared';

/** How often everything is read again, whether or not it seems to have changed. */
const REREAD_MS = 5 * 60 * 1000;
/** An account without a systemd of its own is asked this often whether it has one now. */
const NO_USER_RETRY_MS = 60 * 1000;

export interface UnitRow {
  Name: string;
  Load: string;
  Active: string;
  Sub: string;
  Description: string | null;
}

export interface UnitDetail {
  Pid: number | null;
  ExitCode: number | null;
}

/**
 * Names made up for one run: `systemd-run`'s, and those D-Bus gives a program it
 * started under its own number. They never come back, so they are not services
 * anybody could look out for.
 */
const ONE_RUN_ONLY = /^(?:run-(?:u\d+|r[0-9a-f]{32}|p\d+-i\d+)|dbus-:.*)\.service$/;

/** `list-units --all --plain --no-legend`. The marker some versions put in front is dropped. */
export function ParseUnits(Output: string): UnitRow[] {
  const Rows: UnitRow[] = [];
  for (const Line of Output.split('\n')) {
    const Match = /^\W?\s*(\S+\.service)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(.*?))?\s*$/.exec(Line);
    if (!Match) continue;
    const [, Name, Load, Active, Sub, Description] = Match as unknown as string[];
    // Only named by another unit, not installed. (One that was uninstalled while it
    // ran still runs.)
    if ((Load === 'not-found' && Active === 'inactive') || ONE_RUN_ONLY.test(Name!)) continue;
    Rows.push({
      Name: Name!,
      Load: Load!,
      Active: Active!,
      Sub: Sub!,
      Description: Description && Description !== Name ? Description : null,
    });
  }
  return Rows;
}

/** `list-unit-files --no-legend`: how each unit file is installed, templates included. */
export function ParseUnitFiles(Output: string): Map<string, string> {
  const States = new Map<string, string>();
  for (const Line of Output.split('\n')) {
    const Match = /^(\S+\.service)\s+(\S+)/.exec(Line);
    if (!Match) continue;
    const [, Name, State] = Match as unknown as string[];
    // Another name for a unit that is in the list.
    if (State === 'alias') continue;
    States.set(Name!, State!);
  }
  return States;
}

/** `show -p Id,MainPID,ExecMainCode,ExecMainStatus`: one paragraph for each unit. */
export function ParseDetails(Output: string): Map<string, UnitDetail> {
  const Details = new Map<string, UnitDetail>();
  for (const Paragraph of Output.split(/\n\s*\n/)) {
    const Values = new Map(
      Paragraph.split('\n').map((Line) => {
        const At = Line.indexOf('=');
        return [Line.slice(0, At), Line.slice(At + 1).trim()];
      })
    );
    const Name = Values.get('Id');
    if (!Name) continue;
    const Pid = Number(Values.get('MainPID'));
    // waitid's si_code: 0 has not ended, 1 exited, 2 and 3 ended by a signal,
    // which is given the number a shell gives it.
    const How = Number(Values.get('ExecMainCode'));
    const Status = Number(Values.get('ExecMainStatus'));
    Details.set(Name, {
      Pid: Pid > 0 ? Pid : null,
      ExitCode: !(How > 0) || !Number.isFinite(Status) ? null : How === 1 ? Status : 128 + Status,
    });
  }
  return Details;
}

function StateOf(Row: UnitRow, Detail: UnitDetail | undefined): ServiceState {
  switch (Row.Active) {
    case 'active':
    case 'reloading':
    case 'refreshing':
      return 'running';
    case 'inactive':
      return 'stopped';
    case 'failed':
      return 'failed';
    case 'activating':
      // It ended in an error and systemd is about to try again: one that keeps
      // crashing spends nearly all its time here, and must not read as on its way.
      return Row.Sub.startsWith('auto-restart') && Detail?.ExitCode ? 'failed' : 'starting';
    case 'deactivating':
      return 'stopping';
    default:
      return 'unknown';
  }
}

/**
 * systemd's "disabled" is a unit that is not started at boot and may be started
 * by hand or by another, which is `manual` here; the one that cannot be started
 * at all is "masked".
 */
export function StartupOf(FileState: string | undefined): ServiceStartup | null {
  if (!FileState || FileState === 'bad') return null;
  if (FileState === 'enabled' || FileState === 'enabled-runtime') return 'automatic';
  if (FileState === 'masked' || FileState === 'masked-runtime') return 'disabled';
  return 'manual';
}

/** A unit's own file, or for "getty@tty1.service" the template "getty@.service". */
const FileStateOf = (Files: Map<string, string>, Name: string): string | undefined =>
  Files.get(Name) ?? Files.get(Name.replace(/@.*(?=\.service$)/, '@'));

/** What is remembered of one scope between polls. */
interface ScopeMemory {
  Scope: ServiceScope;
  Arguments: string[];
  /** Where its unit files are. */
  Folders: string[];
  Files: Map<string, string>;
  FilesSignature: string | null;
  /** Active and sub state each unit's detail was read at. */
  Seen: Map<string, string>;
  Details: Map<string, UnitDetail>;
  Descriptions: Map<string, string>;
  ReadAllAt: number;
  Last: ClientService[] | null;
  FailedAt: number;
}

function Remember(Scope: ServiceScope, Arguments: string[], Folders: string[]): ScopeMemory {
  return {
    Scope,
    Arguments,
    Folders,
    Files: new Map(),
    FilesSignature: null,
    Seen: new Map(),
    Details: new Map(),
    Descriptions: new Map(),
    ReadAllAt: -Infinity,
    Last: null,
    FailedAt: -Infinity,
  };
}

/**
 * Changes when a unit is installed, removed, enabled or masked: each of those
 * adds or removes a file or link in one of the folders, or in the `.wants`
 * folders next to them.
 */
async function FoldersSignature(Folders: string[]): Promise<string> {
  const Parts = await Promise.all(
    Folders.map(async (Folder) => {
      try {
        const Entries = await fsp.readdir(Folder, { withFileTypes: true });
        const Inside = Entries.filter((Entry) => /\.(wants|requires)$/.test(Entry.name));
        const Stats = await Promise.all(
          [Folder, ...Inside.map((Entry) => path.join(Folder, Entry.name))].map((Name) =>
            fsp.stat(Name)
          )
        );
        return Stats.map((Stat) => Stat.mtimeMs).join(' ');
      } catch {
        return '-';
      }
    })
  );
  return Parts.join('|');
}

const DETAIL_PROPERTIES = ['show', '--no-pager', '-p', 'Id,MainPID,ExecMainCode,ExecMainStatus'];

async function CollectScope(Memory: ScopeMemory, Now: number): Promise<Result<ClientService[]>> {
  const Ask = (Args: string[]) => RunCommand('systemctl', [...Memory.Arguments, ...Args]);
  const [Failed, Output] = await Ask([
    'list-units',
    '--type=service',
    '--all',
    '--plain',
    '--full',
    '--no-legend',
    '--no-pager',
  ]);
  if (Output === null) return [Failed, null];
  const Rows = ParseUnits(Output);

  const Everything = Now - Memory.ReadAllAt >= REREAD_MS;
  const Signature = await FoldersSignature(Memory.Folders);
  if (Everything || Signature !== Memory.FilesSignature) {
    const [FilesFailed, Files] = await Ask([
      'list-unit-files',
      '--type=service',
      '--full',
      '--no-legend',
      '--no-pager',
    ]);
    // Without it the units that are not loaded would read as gone.
    if (Files === null) return [FilesFailed, null];
    Memory.Files = ParseUnitFiles(Files);
    Memory.FilesSignature = Signature;
  }

  const StateNow = new Map(Rows.map((Row) => [Row.Name, `${Row.Active} ${Row.Sub}`]));
  const Moved = Everything
    ? ['*.service']
    : [...StateNow].filter(([Name, Now_]) => Memory.Seen.get(Name) !== Now_).map(([Name]) => Name);
  if (Moved.length > 0) {
    const [, Details] = await Ask([...DETAIL_PROPERTIES, '--', ...Moved]);
    // Left out when it fails: the state is known, which is what counts.
    if (Details !== null) {
      if (Everything) Memory.Details.clear();
      for (const [Name, Detail] of ParseDetails(Details)) Memory.Details.set(Name, Detail);
      Memory.Seen = StateNow;
    }
  }
  if (Everything) Memory.ReadAllAt = Now;

  const Services: ClientService[] = Rows.map((Row) => {
    if (Row.Description) Memory.Descriptions.set(Row.Name, Row.Description);
    const Detail = Memory.Details.get(Row.Name);
    const State = StateOf(Row, Detail);
    return {
      Name: Row.Name,
      Scope: Memory.Scope,
      DisplayName: Row.Description,
      State,
      Startup: Row.Load === 'masked' ? 'disabled' : StartupOf(FileStateOf(Memory.Files, Row.Name)),
      Pid: Detail?.Pid ?? null,
      ExitCode: State === 'running' ? null : (Detail?.ExitCode ?? null),
    };
  });
  for (const [Name, FileState] of Memory.Files) {
    // Loaded, and so in the list already, or a template, of which only instances run.
    if (StateNow.has(Name) || Name.endsWith('@.service')) continue;
    Services.push({
      Name,
      Scope: Memory.Scope,
      DisplayName: Memory.Descriptions.get(Name) ?? null,
      // Not loaded: nothing of it can be running.
      State: 'stopped',
      Startup: StartupOf(FileState),
      Pid: null,
      ExitCode: null,
    });
  }
  Memory.Last = Services;
  return [null, Services];
}

function Folders(Kind: 'system' | 'user'): string[] {
  const Roots = ['/etc', '/run', '/usr/local/lib', '/usr/lib', '/lib'];
  const Shared = Roots.map((Root) => `${Root}/systemd/${Kind}`);
  if (Kind === 'system') return Shared;
  const Config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const Data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  // Without it, a unit that is only there until the machine restarts would be
  // known while it runs, and gone from the list once it is stopped.
  const Runtime = process.env.XDG_RUNTIME_DIR;
  return [
    ...Shared,
    ...[Config, Data, ...(Runtime ? [Runtime] : [])].map((Root) => `${Root}/systemd/user`),
  ];
}

let System = Remember('system', [], Folders('system'));
let User = Remember('user', ['--user'], Folders('user'));

/** Having no systemd of one's own (nobody signed in at a desktop, say) is not an error. */
async function CollectUser(Now: number): Promise<ClientService[]> {
  if (!User.Last && Now - User.FailedAt < NO_USER_RETRY_MS) return [];
  const [, Services] = await CollectScope(User, Now);
  if (Services) return Services;
  User.FailedAt = Now;
  return AsUnknown(User.Last ?? []);
}

export const Collector: ServiceCollector = {
  Backend: 'systemd',

  /** The way systemd's own sd_booted() finds out. */
  IsSupported: () =>
    fsp.stat('/run/systemd/system').then(
      () => true,
      () => false
    ),

  async Collect(): Promise<Result<ServiceReading>> {
    const Now = Date.now();
    const [[Failed, Services], Own] = await Promise.all([
      CollectScope(System, Now),
      CollectUser(Now),
    ]);
    if (!Services) return [Failed, null];
    return [null, { Services: [...Services, ...Own], Hidden: false, AdministratorEveryMs: null }];
  },

  // Nothing is hidden from an ordinary account here.
  ReadAsAdministrator: () => Promise.resolve(null),
  ForgetAdministrator(): void {},

  Control(Service, Action, Run): Promise<string | null> {
    return ControlUnit(Service, Action, Run).finally(() => {
      // Running before and after a restart, but as another process.
      (Service.Scope === 'user' ? User : System).Seen.delete(Service.Name);
    });
  },
};

export const _internal = {
  /** Test seam: remember nothing. */
  Reset(): void {
    System = Remember('system', [], Folders('system'));
    User = Remember('user', ['--user'], Folders('user'));
  },
};
