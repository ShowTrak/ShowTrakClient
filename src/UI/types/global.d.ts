// Globals available to the renderer windows.
//
// Each preload exposes exactly one bridge object, and the interfaces come from
// @showtrak/protocol/client - the same contract the preloads implement - so a
// channel added on one side and not the other fails to compile.

import type {
  ClientPreloadAPI,
  IdentifyPreloadAPI,
  LaunchCountdownPreloadAPI,
} from '@showtrak/protocol/client';
import type { RemoteDesktopCaptureAPI } from './remote-desktop-capture';

declare global {
  interface Window {
    /** Config window bridge (src/preload.ts). */
    API: ClientPreloadAPI;
    /** Identify overlay bridge (src/identify-preload.ts); absent elsewhere. */
    IdentifyAPI?: IdentifyPreloadAPI;
    /** Launch countdown bridge (src/launch-countdown-preload.ts); absent elsewhere. */
    LaunchCountdownAPI?: LaunchCountdownPreloadAPI;
    /** Remote Desktop capture page bridge (src/remote-desktop-preload.ts); absent elsewhere. */
    RemoteDesktopCaptureAPI?: RemoteDesktopCaptureAPI;
  }

  /** The frames of a track, one by one. In Chromium, and not in TypeScript's DOM types. */
  class MediaStreamTrackProcessor {
    constructor(Options: { track: MediaStreamTrack; maxBufferSize?: number });
    readonly readable: ReadableStream<VideoFrame>;
  }
}

export {};
