import { execFile } from 'node:child_process';

import type { ClientService } from '@showtrak/protocol';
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

/** One platform's way to read its services. */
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
