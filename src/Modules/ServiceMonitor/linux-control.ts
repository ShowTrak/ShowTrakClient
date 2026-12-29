// Starting and stopping a systemd unit. systemctl waits until it is done and says
// whether it worked; what happened to the unit is read from its properties, not
// from the paragraph systemctl prints for somebody at a terminal.
import { promises as fsp } from 'node:fs';

import type { ClientService, ServiceAction } from '@showtrak/protocol';
import { Wait } from '../Utils';
import { CouldNot, RunCommand, WATCH_MS, type RunAction } from './shared';

const LOOK_EVERY_MS = 500;
const PROPERTIES = 'LoadState,ActiveState,SubState,Result,ExecMainCode,ExecMainStatus,NRestarts';

type Unit = Map<string, string>;

async function Look(Scope: string[], Name: string): Promise<Unit | null> {
  const [, Output] = await RunCommand('systemctl', [
    ...Scope,
    'show',
    '--no-pager',
    '-p',
    PROPERTIES,
    '--',
    Name,
  ]);
  if (Output === null) return null;
  return new Map(
    Output.split('\n').map((Line) => {
      const At = Line.indexOf('=');
      return [Line.slice(0, At), Line.slice(At + 1).trim()];
    })
  );
}

/** How the unit's last run went wrong, or null when nothing says so. */
function WhatWentWrong(Unit: Unit): string | null {
  const Status = Number(Unit.get('ExecMainStatus'));
  // waitid's si_code: 1 exited, 2 and 3 ended by a signal.
  const How = Number(Unit.get('ExecMainCode'));
  if (Unit.get('Result') === 'timeout') return 'it did not respond in time';
  if (How === 1 && Status === 203) return 'its program was not found or could not be run';
  if (How === 1 && Status > 0) return `it ended with exit code ${Status}`;
  if (How > 1) return `it was ended by signal ${Status}`;
  switch (Unit.get('Result')) {
    case 'start-limit-hit':
      return 'it failed too often in a short time. Try again in a moment';
    case 'resources':
      return 'something it needs is missing, such as a file';
    default:
      return null;
  }
}

function WhyRefused(Errors: string, Code: number | null, Unit: Unit | null): string {
  if (/by dependency only/i.test(Errors)) return 'only the system itself may do that';
  if (/access denied|authentication|not permitted/i.test(Errors)) return 'access was refused';
  if (Unit?.get('LoadState') === 'masked') return 'it is disabled';
  if (Unit?.get('LoadState') === 'not-found') return 'it is no longer installed';
  if (/dependency job/i.test(Errors)) return 'a service it depends on did not start';
  return (Unit && WhatWentWrong(Unit)) ?? `systemctl ended with code ${Code ?? 'unknown'}`;
}

/**
 * systemctl is content as soon as the program has been started: look for a moment
 * whether it stays. One that did its work and ended without an error is fine.
 */
async function Watch(Read: () => Promise<Unit | null>): Promise<string | null> {
  let Restarts: number | null = null;
  for (let Waited = 0; ; Waited += LOOK_EVERY_MS) {
    const Unit = await Read();
    if (!Unit) return null;
    const Trying = Unit.get('SubState')?.startsWith('auto-restart');
    const Wrong = WhatWentWrong(Unit);
    if (Unit.get('ActiveState') === 'failed' || (Trying && Wrong)) {
      return `It did not stay running: ${Wrong ?? 'it ended in an error'}`;
    }
    // Started again so fast that no look finds it down.
    const Now = Number(Unit.get('NRestarts') || 0);
    if (!Trying && Restarts !== null && Now > Restarts) {
      return 'It did not stay running: it keeps ending and being started again';
    }
    Restarts ??= Now;
    if (Waited >= WATCH_MS) return null;
    await Wait(LOOK_EVERY_MS);
  }
}

/** Whether this client runs in the unit (its own, or its account's user@1000.service). */
async function HoldsThisClient(Name: string): Promise<boolean> {
  const Groups = await fsp.readFile('/proc/self/cgroup', 'utf8').catch(() => '');
  return Groups.split(/[/\n]/).includes(Name);
}

export async function ControlUnit(
  { Name, Scope }: ClientService,
  Action: ServiceAction,
  Run: RunAction
): Promise<string | null> {
  if (Action === 'stop' && (await HoldsThisClient(Name))) {
    return 'It was not stopped, because ShowTrak Client runs in it and could not start it again';
  }
  const Whose = Scope === 'user' ? ['--user'] : [];
  const Read = () => Look(Whose, Name);
  const { Code, Errors } = await Run('systemctl', [
    ...Whose,
    '--no-ask-password',
    Action,
    '--',
    Name,
  ]);
  if (Code !== 0) return CouldNot(Action, WhyRefused(Errors, Code, await Read()));
  if (Action !== 'stop') return Watch(Read);
  const State = (await Read())?.get('ActiveState');
  if (State !== 'active' && State !== 'activating') return null;
  return 'It was stopped, but something on this machine started it again';
}
