import fs from 'node:fs';

export async function Wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** For the operator, when `AnswerWithin` had to answer before something was done. */
export const TAKES_LONGER =
  'This is taking longer than usual. It carries on, and its state here keeps updating';

/** What `Working` comes to, or `TooLong` when that takes longer. It is not stopped. */
export function AnswerWithin<T>(Ms: number, Working: Promise<T>, TooLong: () => T): Promise<T> {
  let Timer: NodeJS.Timeout | undefined;
  const Late = new Promise<T>((Resolve) => {
    Timer = setTimeout(() => Resolve(TooLong()), Ms);
  });
  return Promise.race([Working, Late]).finally(() => clearTimeout(Timer));
}

export function IsRunning(Pid: number): boolean {
  try {
    process.kill(Pid, 0);
    return true;
  } catch (Err) {
    // Not allowed to signal it, which has more rights than this process: there.
    return (Err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Read a `ServerIdentity`-shaped token off an arbitrary object.
 *
 * This ladder was written out by hand in eight places across six files, in two
 * subtly different flavours - some yielding `''` on absence, some `null`. That
 * difference matters: the identity check is what stops a recovering client
 * re-homing itself onto another operator's server on a shared LAN, and `''` vs
 * `null` decides whether "no identity advertised" reads as unconstrained or as a
 * mismatch.
 *
 * Returns the trimmed token, or `''` when the source is absent, not an object, or
 * the value is missing / blank / not a string. Call sites that need `null` write
 * `ReadIdentityToken(x) || null`, so the choice is visible at the site rather
 * than buried in one of two near-identical ladders.
 */
export function ReadIdentityToken(Source: unknown, Key = 'ServerIdentity'): string {
  if (!Source || typeof Source !== 'object') return '';
  const Value = (Source as Record<string, unknown>)[Key];
  return typeof Value === 'string' ? Value.trim() : '';
}

/**
 * Best-effort human-readable message for an unknown thrown value.
 *
 * Objects are read via `.message` and fall back when it is empty, rather than
 * being stringified: `String(new Error(''))` is the useless literal `'Error'`,
 * and `String({})` is `'[object Object]'` - both would show up verbatim in the
 * operator's status panel.
 *
 * Non-objects ARE stringified before the fallback, because several modules here
 * reject with a bare string and reporting the generic fallback instead would
 * discard the only diagnostic available.
 */
export function ErrorMessage(Err: unknown, Fallback = 'Unknown error'): string {
  if (Err && typeof Err === 'object') {
    const Message = (Err as { message?: unknown }).message;
    return Message ? String(Message) : Fallback;
  }
  if (Err) return String(Err);
  return Fallback;
}

/**
 * A parsed file or payload that should have the shape `T` but has not been
 * checked: `T`'s keys, every one optional and `unknown`. A record from IsRecord
 * (@showtrak/protocol/common) assigns to it, so reads are spelled with the
 * contract's own key names (a typo fails to compile) while each value is still
 * checked before use.
 */
export type Unverified<T> = { [K in keyof T]?: unknown };

/**
 * `?name=value&...` for a window's `loadFile({ search })`, in the object's key
 * order, each value through encodeURIComponent (names are plain identifiers and
 * go in as they are).
 *
 * Typed by the page's query contract (IdentifyOverlayQuery, LaunchCountdownQuery
 * in @showtrak/protocol/client), so the names the main process writes are the
 * names the page reads.
 */
export function ToQueryString<T extends { [K in keyof T]: string }>(Query: T): string {
  const Names = Object.keys(Query) as (keyof T & string)[];
  return `?${Names.map((Name) => `${Name}=${encodeURIComponent(Query[Name])}`).join('&')}`;
}

/** The shape every telemetry delta takes: what appeared, what went, what moved. */
export interface KeyedDiff<T> {
  Added: T[];
  /** Keys of entries present before and absent now. */
  Removed: string[];
  Changed: T[];
}

/**
 * Diff two snapshots of a keyed collection.
 *
 * Used by every telemetry source that reports incrementally (network
 * interfaces, displays, running applications). Sharing one implementation keeps
 * the three deltas consistent about what "changed" means, and means the edge
 * cases - an entry with no usable key, a duplicate key within one snapshot -
 * are handled the same way everywhere rather than three times over.
 *
 * `key` identifies an entry across snapshots; entries it returns null for are
 * skipped entirely, since they can be neither tracked nor removed. `signature`
 * decides whether an entry that is present in both has actually changed.
 */
export function DiffByKey<T>(
  Previous: readonly T[],
  Next: readonly T[],
  key: (item: T) => string | null,
  signature: (item: T) => string
): KeyedDiff<T> {
  const previousByKey = new Map<string, T>();
  for (const item of Previous) {
    const Key = key(item);
    if (Key) previousByKey.set(Key, item);
  }

  const Added: T[] = [];
  const Changed: T[] = [];
  const seen = new Set<string>();

  for (const item of Next) {
    const Key = key(item);
    if (!Key || seen.has(Key)) continue;
    seen.add(Key);
    const before = previousByKey.get(Key);
    if (!before) {
      Added.push(item);
      continue;
    }
    if (signature(before) !== signature(item)) Changed.push(item);
  }

  const Removed: string[] = [];
  for (const Key of previousByKey.keys()) {
    if (!seen.has(Key)) Removed.push(Key);
  }

  return { Added, Removed, Changed };
}

/** Whether a diff carries nothing at all, and so is not worth emitting. */
export function IsEmptyDiff<T>(Diff: KeyedDiff<T>): boolean {
  return Diff.Added.length === 0 && Diff.Removed.length === 0 && Diff.Changed.length === 0;
}

/**
 * The full path of an executable on PATH, or null when there is none.
 *
 * Optional helpers (xdotool, nvidia-smi) are looked up this way ONCE and the
 * answer cached by the caller, rather than discovered by spawning them and
 * catching ENOENT on every poll - a failed spawn is not free, and a monitor that
 * polls every few seconds would pay it forever on every machine without the tool.
 *
 * `Exists` is injectable for tests; by default it asks the filesystem whether the
 * candidate is an executable file (on Windows, any file: there is no execute bit,
 * which is what PATHEXT stands in for).
 */
export function FindOnPath(
  Command: string,
  Env: NodeJS.ProcessEnv = process.env,
  Platform: string = process.platform,
  Exists: (Candidate: string) => boolean = DefaultExecutableExists
): string | null {
  if (!Command) return null;
  const Separator = Platform === 'win32' ? ';' : ':';
  const Slash = Platform === 'win32' ? '\\' : '/';
  const RawPath = Env.PATH ?? Env.Path ?? '';
  const Directories = String(RawPath)
    .split(Separator)
    .map((Entry) => Entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  const Extensions =
    Platform === 'win32'
      ? [
          '',
          ...String(Env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
            .split(';')
            .map((Entry) => Entry.trim().toLowerCase())
            .filter(Boolean),
        ]
      : [''];
  for (const Directory of Directories) {
    const Base = Directory.endsWith(Slash) ? Directory : `${Directory}${Slash}`;
    for (const Extension of Extensions) {
      const Candidate = `${Base}${Command}${Extension}`;
      try {
        if (Exists(Candidate)) return Candidate;
      } catch (_error) {
        // An unreadable PATH entry is the same as a missing one.
      }
    }
  }
  return null;
}

function DefaultExecutableExists(Candidate: string): boolean {
  try {
    const Stats = fs.statSync(Candidate);
    if (!Stats.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(Candidate, fs.constants.X_OK);
    return true;
  } catch (_error) {
    return false;
  }
}
