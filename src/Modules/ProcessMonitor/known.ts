// What this client has to open to start an application again: what it saw running
// under that name itself, kept across its restarts. Only ever the program, never
// the arguments it ran with or anything a server sent.
//
// The file is one this account can write, and what it names may be started as
// administrator where the program asks for that. That gives nobody anything new:
// with the administrator helper installed, any program of this account can have
// administrator rights already, which is said where the helper is installed.
import path from 'node:path';

import { Manager as AppDataManager } from '../AppData';
import { CreateLogger } from '../Logger';
import { ErrorMessage } from '../Utils';
import { ReadTextFileSync, ReplaceFileSync } from '../Utils/held-files';

const Logger = CreateLogger('ProcessMonitor');

/** What to open for an application. */
export interface ApplicationSource {
  /** Its program; on macOS its bundle. */
  Path: string;
  /** Windows: the id a Store app is opened by. */
  AppId?: string;
  /** Linux: the desktop entry it was opened from. */
  Entry?: string;
}

interface KnownApplication extends ApplicationSource {
  Name: string;
}

/** On Linux every process of the account counts as an application. */
const MAX_KNOWN = 500;
/** New ones are written together, not each with a write of its own. */
const WRITE_AFTER_MS = 30 * 1000;

// By lower-cased name, the longest unseen first.
let known: Map<string, KnownApplication> | null = null;
// Seen since this client started.
const seen = new Set<string>();
let timer: NodeJS.Timeout | null = null;

const KeyOf = (Name: string): string => Name.trim().toLowerCase();

function StorePath(): string {
  return path.join(AppDataManager.GetProfileDirectory(), 'KnownApplications.json');
}

function Read(): Map<string, KnownApplication> {
  const Found = new Map<string, KnownApplication>();
  let Raw: unknown;
  try {
    Raw = JSON.parse(ReadTextFileSync(StorePath()));
  } catch {
    // None yet, or unreadable: learnt again as applications are seen.
    return Found;
  }
  for (const Entry of Array.isArray(Raw) ? (Raw as unknown[]) : []) {
    if (!Entry || typeof Entry !== 'object') continue;
    const { Name, Path, AppId, Entry: From } = Entry as Record<string, unknown>;
    if (typeof Name !== 'string' || !Name || typeof Path !== 'string') continue;
    Found.set(KeyOf(Name), {
      Name,
      Path,
      ...(typeof AppId === 'string' ? { AppId } : {}),
      ...(typeof From === 'string' ? { Entry: From } : {}),
    });
  }
  return Found;
}

function Write(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!known) return;
  try {
    AppDataManager.Initialize();
    ReplaceFileSync(StorePath(), JSON.stringify([...known.values()], null, 2));
  } catch (Err) {
    Logger.warn(`Known applications were not saved: ${ErrorMessage(Err)}`);
  }
}

/** Whether what is known says this already. Opened from elsewhere, it still has its desktop entry. */
const IsKnownAs = (Before: ApplicationSource | undefined, Source: ApplicationSource): boolean =>
  !!Before &&
  Before.Path === Source.Path &&
  Before.AppId === Source.AppId &&
  (!Source.Entry || Before.Entry === Source.Entry);

export interface SeenApplication {
  Name: string;
  Source?: ApplicationSource;
}

/**
 * Remember the applications of a sample. Of several running under one name, one
 * opened from a desktop entry counts first, then the one that is known already.
 */
export function Learn(Applications: SeenApplication[]): void {
  known ??= Read();
  const Found = new Map<string, KnownApplication>();
  for (const { Name, Source } of Applications) {
    if (!Source) continue;
    const Key = KeyOf(Name);
    const Best = Found.get(Key);
    const Better = !Best || (!Best.Entry && (!!Source.Entry || IsKnownAs(known.get(Key), Source)));
    if (Better) Found.set(Key, { Name, ...Source });
  }
  let Changed = false;
  for (const [Key, Application] of Found) {
    const Before = known.get(Key);
    const IsNews = !IsKnownAs(Before, Application);
    if (!IsNews && seen.has(Key)) continue;
    seen.add(Key);
    known.delete(Key);
    known.set(Key, IsNews ? Application : Before!);
    Changed ||= IsNews;
  }
  if (!Changed) return;
  for (const Key of known.keys()) {
    if (known.size <= MAX_KNOWN) break;
    known.delete(Key);
  }
  if (timer) return;
  timer = setTimeout(Write, WRITE_AFTER_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

/** What to open for the application of that name; null when it was never seen. */
export function Recall(Name: string): KnownApplication | null {
  known ??= Read();
  return known.get(KeyOf(Name)) ?? null;
}

/** Write now what was still to be written. */
export function Save(): void {
  if (timer) Write();
}

export const _constants = { MAX_KNOWN, WRITE_AFTER_MS };
