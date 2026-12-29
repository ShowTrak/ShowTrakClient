// Where the guided setup of Remote Desktop was, kept on disk because macOS has an
// app restart to be given Screen Recording: its own "Quit & Reopen", or the
// button in the setup. After that restart the config window opens at the next step.
//
// That is the only time this app opens a window by itself, and this machine's
// screen may be in front of an audience. So a note counts once, for a few minutes,
// and only while the machine has been on since: somebody was at it just now.
import fs from 'fs';
import os from 'os';

import type { RemoteDesktopSetup, RemoteDesktopSetupStep } from '@showtrak/protocol/client';
import type { Unverified } from '../Utils';
import { ReplaceFileSync } from '../Utils/held-files';

export const NOTE_LIFETIME_MS = 10 * 60_000;

const STEPS: readonly RemoteDesktopSetupStep[] = ['screen-recording', 'accessibility', 'service'];

/** A setup as somebody else describes it, or null when that is not one. */
export function ReadSetup(Value: unknown): RemoteDesktopSetup | null {
  const Given = (Value && typeof Value === 'object' ? Value : {}) as Unverified<RemoteDesktopSetup>;
  const { Mode, Steps } = Given;
  if (Mode !== 'control' && Mode !== 'view') return null;
  if (!Array.isArray(Steps)) return null;
  return { Mode, Steps: STEPS.filter((Step) => Steps.includes(Step)) };
}

export function WriteNote(File: string, Setup: RemoteDesktopSetup): void {
  ReplaceFileSync(File, JSON.stringify({ ...Setup, At: Date.now() }));
}

export function RemoveNote(File: string): void {
  fs.rmSync(File, { force: true });
}

/** The setup to go on with, or null. The note is gone afterwards either way. */
export function TakeNote(File: string): RemoteDesktopSetup | null {
  let Raw: string;
  try {
    Raw = fs.readFileSync(File, 'utf8');
    RemoveNote(File);
  } catch {
    // None, which is nearly always; or one that cannot be removed, and would then
    // open the window at every start.
    return null;
  }
  try {
    const Note = JSON.parse(Raw) as { At?: unknown };
    const Age = Date.now() - Number(Note.At);
    const UpFor = os.uptime() * 1000;
    if (!(Age >= 0 && Age < Math.min(NOTE_LIFETIME_MS, UpFor))) return null;
    return ReadSetup(Note);
  } catch {
    return null;
  }
}
