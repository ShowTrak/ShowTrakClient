import { execFile } from 'node:child_process';

import type { ClientService, ServiceAction } from '@showtrak/protocol';
import type { Result } from '../../types/client';
import { CLocaleEnv } from '../StorageMonitor/df';
import { LowerChildPriority } from '../Utils/process-priority';

/** What one read of the platform produced. */
export interface ServiceReading {
  Services: ClientService[];
  /** The system hides something from an ordinary account, whether or not it has been read since. */
  Hidden: boolean;
  /**
   * How long after a read with administrator rights the next one tells something
   * new; null when it would not.
   */
  AdministratorEveryMs: number | null;
}

/** Runs one of the platform's own programs as administrator and answers what it printed. */
export type RunAsAdministrator = (File: string, Args: string[]) => Promise<Result<string>>;

/** What a program that was run to start or stop something said about it. */
export interface ActionOutput {
  /** Null when it was ended by a signal. */
  Code: number | null;
  Output: string;
  Errors: string;
}

/** Runs one of the platform's own programs with the rights the service needs. Rejects when it cannot. */
export type RunAction = (File: string, Args: string[]) => Promise<ActionOutput>;

/** One platform's way to read its services, and to start and stop them. */
export interface ServiceCollector {
  /** The facility that answers: "windows", "systemd" or "launchd". */
  Backend: string;
  /** Whether this machine has that facility at all. */
  IsSupported(): Promise<boolean>;
  /** Read as the account the client runs as, with what `ReadAsAdministrator` found merged in. */
  Collect(): Promise<Result<ServiceReading>>;
  /** Read what is hidden from this account. Answers what went wrong, or null. */
  ReadAsAdministrator(Run: RunAsAdministrator): Promise<unknown>;
  /** The rights are gone: what was read with them no longer counts. */
  ForgetAdministrator(): void;
  /**
   * Start, stop or restart a service from the last read, and look at what came of
   * it. Answers why it did not work, in words for the operator, or null.
   */
  Control(Service: ClientService, Action: ServiceAction, Run: RunAction): Promise<string | null>;
}

/** How often what is hidden is read as administrator, while something may be going on. */
export const ADMINISTRATOR_INTERVAL_MS = 30 * 1000;

/** How a service is identified, here and on the server. */
export function ServiceKey(Service: Pick<ClientService, 'Name' | 'Scope'>): string {
  return `${Service.Scope}:${Service.Name.toLowerCase()}`;
}

/**
 * The signed-in account's services when they could not be read this time and
 * could be before: still there as far as anybody knows, doing nobody knows what.
 * Left out they would read as gone.
 */
export function AsUnknown(Services: ClientService[]): ClientService[] {
  return Services.map((Service) => ({ ...Service, State: 'unknown', Pid: null }));
}

/** How long a service that was just started has to keep running to count as started. */
export const WATCH_MS = 2000;

/** The start of what the operator reads when an action did not work. */
export function CouldNot(Action: ServiceAction, Reason: string): string {
  const Done = { start: 'started', stop: 'stopped', restart: 'restarted' }[Action];
  return `It could not be ${Done}: ${Reason}`;
}

const COMMAND_TIMEOUT_MS = 10000;

/** Run a program once, below normal priority, with untranslated output. */
export function RunCommand(File: string, Args: string[]): Promise<Result<string>> {
  return new Promise((resolve) => {
    const Child = execFile(
      File,
      Args,
      {
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: CLocaleEnv(),
      },
      (Error_, Stdout) => {
        // Not Node's own message: that carries the whole command line.
        if (Error_)
          return resolve([new Error(`${File} failed (${Error_.code ?? 'stopped'})`), null]);
        return resolve([null, String(Stdout || '')]);
      }
    );
    LowerChildPriority(Child);
  });
}
