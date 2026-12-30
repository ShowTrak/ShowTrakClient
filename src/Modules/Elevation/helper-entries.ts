// What the administrator helper has running for its client, and how what
// those programs and shells write reaches that client: held back while the
// client is not keeping up, let go when it has caught up, stopped on request.
import type { ChildProcess } from 'child_process';

import type { HelperDependencies, HelperPty } from './helper-core';
import type { FromHelper } from './wire';

export interface PipeEntry {
  Kind: 'pipe';
  Child: ChildProcess;
  /** The client talks to it: it has nothing to do once the client has gone. */
  Listens: boolean;
}

export interface PtyEntry {
  Kind: 'pty';
  Pty: HelperPty;
  /** The client asked for it to be held back (the Live Terminal's own flow control). */
  Paused: boolean;
}

/** What one helper keeps: what it was given, and what it has running. */
export interface HelperState {
  readonly Deps: HelperDependencies;
  readonly Entries: Map<number, PipeEntry | PtyEntry>;
  Connected: boolean;
  // The client is not keeping up: nothing is read from what is running, so
  // what it writes waits in the system's own (small) buffers and not, without
  // limit, in the memory of a process that runs as administrator.
  Congested: boolean;
}

const SAFE_SIGNALS = new Set(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP']);

export function Reason(Err: unknown): string {
  return Err instanceof Error && Err.message ? Err.message : String(Err);
}

export function Quietly(Step: () => void): void {
  try {
    Step();
  } catch {
    // Already gone: there is nothing to do about it.
  }
}

export function Hold(Entry: PipeEntry | PtyEntry): void {
  if (Entry.Kind === 'pty') {
    Quietly(() => Entry.Pty.pause());
    return;
  }
  Quietly(() => Entry.Child.stdout?.pause());
  Quietly(() => Entry.Child.stderr?.pause());
}

export function LetGo(Entry: PipeEntry | PtyEntry): void {
  if (Entry.Kind === 'pty') {
    // Unless the client itself asked for it to be held.
    if (!Entry.Paused) Quietly(() => Entry.Pty.resume());
    return;
  }
  Quietly(() => Entry.Child.stdout?.resume());
  Quietly(() => Entry.Child.stderr?.resume());
}

export function Send(State: HelperState, Message: FromHelper): void {
  const { Deps, Entries } = State;
  if (!State.Connected) return;
  try {
    if (Deps.Send(Message) === false && !State.Congested) {
      State.Congested = true;
      for (const Entry of Entries.values()) Hold(Entry);
    }
  } catch (Err) {
    Deps.Log(`Could not send to the client: ${Reason(Err)}`);
  }
}

export function Kill(State: HelperState, Entry: PipeEntry | PtyEntry, Signal: unknown): void {
  const { Deps } = State;
  const Named = typeof Signal === 'string' && SAFE_SIGNALS.has(Signal) ? Signal : undefined;
  if (Entry.Kind === 'pipe') {
    Quietly(() => Entry.Child.kill(Named as NodeJS.Signals | undefined));
    return;
  }
  // A Windows pseudo-terminal takes no signals: it is simply closed.
  Quietly(() => Entry.Pty.kill(Deps.Platform === 'win32' ? undefined : Named));
}
