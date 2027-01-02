// One small picture of one monitor, for a tile on the server's wall of screens.
//
// The native program takes it (./still-program). This is how Electron does, for
// where the program cannot. Taken in the client's own main process, with no window,
// and only when the server asks: nothing here keeps a timer or a subscription.
// Whether it may be taken at all is decided before this is called (./index), and
// has to be: on macOS, asking for a picture without the permission would put a
// question on the screen.
//
// Loaded with the first request, never at startup.
import crypto from 'crypto';

import type { RemoteDesktopStillRequest, RemoteDesktopStillResult } from '@showtrak/protocol';
import type { Unverified } from '../Utils';

/** What this needs of Electron's `desktopCapturer` and the picture it hands over. */
export interface StillImage {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  toBitmap(): Buffer;
  toJPEG(Quality: number): Buffer;
}
export interface StillSource {
  display_id: string;
  thumbnail: StillImage;
}
export type GetSources = (Options: {
  types: 'screen'[];
  thumbnailSize: { width: number; height: number };
}) => Promise<StillSource[]>;

// Every monitor is captured at the size asked for, so the size is held down.
const MAX_SIDE = 1920;
const MIN_SIDE = 32;

function Within(Value: unknown, Min: number, Max: number, Otherwise: number): number {
  const Asked = Number(Value);
  if (!Number.isFinite(Asked)) return Otherwise;
  return Math.round(Math.min(Max, Math.max(Min, Asked)));
}

/** The picture of the monitor asked for. With one monitor there is no doubt which. */
export function PickSource(Sources: StillSource[], DisplayID: string): StillSource | null {
  const Named = Sources.find((Source) => String(Source.display_id) === DisplayID);
  if (Named) return Named;
  const Only = Sources.length === 1 ? Sources[0] : null;
  return Only && !Only.display_id ? Only : null;
}

/** What is asked for, held to what makes sense. */
export function ReadSize(Request: Unverified<RemoteDesktopStillRequest>): {
  Width: number;
  Height: number;
  Quality: number;
} {
  return {
    Width: Within(Request.MaxWidth, MIN_SIDE, MAX_SIDE, 480),
    Height: Within(Request.MaxHeight, MIN_SIDE, MAX_SIDE, 270),
    Quality: Within(Request.Quality, 1, 100, 60),
  };
}

export async function TakeStill(
  Request: Unverified<RemoteDesktopStillRequest>,
  DisplayID: string,
  Capture: GetSources
): Promise<RemoteDesktopStillResult> {
  const Most = ReadSize(Request);
  const { Quality } = Most;
  const Size = { width: Most.Width, height: Most.Height };
  const Sources = await Capture({ types: ['screen'], thumbnailSize: Size });
  const Source = PickSource(Sources, DisplayID);
  if (!Source || Source.thumbnail.isEmpty()) {
    return { Ok: false, Error: 'The screen gave no picture' };
  }
  const { width: Width, height: Height } = Source.thumbnail.getSize();
  // The pixels decide whether anything changed, not the JPEG: compressing it is
  // most of the work, and is only done for a picture the server does not have.
  const Hash = crypto
    .createHash('sha1')
    .update(`${DisplayID} ${Width}x${Height} ${Quality}\n`)
    .update(Source.thumbnail.toBitmap())
    .digest('hex');
  return {
    Ok: true,
    Hash,
    Image: Hash === Request.Since ? null : Source.thumbnail.toJPEG(Quality),
    Width,
    Height,
  };
}

/**
 * Runs one thing at a time, in the order they were asked for, and refuses more
 * once a few are waiting: a server that asks faster than this machine answers
 * must not pile work up on it.
 */
export function CreateQueue(MaxWaiting = 4): <T>(Work: () => Promise<T>) => Promise<T> {
  let Last: Promise<unknown> = Promise.resolve();
  let Waiting = 0;
  return <T>(Work: () => Promise<T>): Promise<T> => {
    if (Waiting >= MaxWaiting) return Promise.reject(new Error('Busy with earlier pictures'));
    Waiting += 1;
    const Mine = Last.then(Work, Work).finally(() => {
      Waiting -= 1;
    });
    Last = Mine.catch(() => {});
    return Mine;
  };
}
