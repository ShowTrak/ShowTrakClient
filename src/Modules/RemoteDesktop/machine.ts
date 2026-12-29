// What Remote Desktop has to know about this machine, read and never asked for:
// nothing here puts a question on the screen, touches the capture system or
// starts a process. Cheap enough to read again each time somebody wants to know,
// so there is no timer keeping it up to date.
import type { Display, Rectangle } from 'electron';

import { Manager as ServerTrust } from '../ServerTrust';
import type { MachineFacts } from './availability';
import { FindProgram } from './program';
import { ServiceIsUsable, ServiceState } from './service-record';
import type { Bounds } from './wire';

type ElectronModule = typeof import('electron');

/** Electron, or null outside it (unit tests). */
function Electron(): Partial<ElectronModule> | null {
  try {
    const Loaded = require('electron') as unknown;
    return Loaded && typeof Loaded === 'object' ? (Loaded as Partial<ElectronModule>) : null;
  } catch {
    return null;
  }
}

/** What kind of desktop session this is (Linux). */
export function DisplayServer(Env: NodeJS.ProcessEnv): 'x11' | 'wayland' | 'none' {
  // A Wayland desktop sets DISPLAY as well, for older programs, and shows those
  // a black screen: so it is asked about first.
  if (Env.WAYLAND_DISPLAY || Env.XDG_SESSION_TYPE === 'wayland') return 'wayland';
  return Env.DISPLAY ? 'x11' : 'none';
}

/** macOS: the two permissions. Both calls only read. */
function Permissions(): MachineFacts['Permissions'] {
  const Preferences = Electron()?.systemPreferences;
  if (!Preferences) return { ScreenRecording: false, Accessibility: false };
  return {
    ScreenRecording: Preferences.getMediaAccessStatus('screen') === 'granted',
    // false: do not ask for it.
    Accessibility: Preferences.isTrustedAccessibilityClient(false),
  };
}

export function ReadMachine(): MachineFacts {
  const Platform = process.platform;
  const Certificate = Platform === 'win32' ? (ServerTrust.Get()?.Certificate ?? null) : null;
  return {
    Platform,
    Display: Platform === 'linux' ? DisplayServer(process.env) : null,
    Permissions: Platform === 'darwin' ? Permissions() : null,
    MacVersion: Platform === 'darwin' ? process.getSystemVersion() : null,
    Program: FindProgram() !== null,
    Service: Platform === 'win32' ? ServiceState(Certificate) : null,
    ServiceUsable: Platform === 'win32' && ServiceIsUsable(Certificate),
  };
}

/** The monitors, in the order Identify numbers them. Empty when there is no asking. */
export function ListDisplays(): Display[] {
  return Electron()?.screen?.getAllDisplays() ?? [];
}

/** Call back when a monitor comes, goes or changes. Answers what stops it. */
export function WatchDisplays(OnChange: () => void): () => void {
  const Screen = Electron()?.screen;
  if (!Screen) return () => {};
  Screen.on('display-added', OnChange);
  Screen.on('display-removed', OnChange);
  Screen.on('display-metrics-changed', OnChange);
  return () => {
    Screen.removeListener('display-added', OnChange);
    Screen.removeListener('display-removed', OnChange);
    Screen.removeListener('display-metrics-changed', OnChange);
  };
}

/**
 * A monitor in the coordinates the system takes mouse input in: pixels on
 * Windows and X11, where Electron's own are scaled, and Electron's own on macOS.
 */
export function InputBounds(Shown: Pick<Display, 'bounds' | 'scaleFactor'>): Bounds {
  const { x, y, width, height }: Rectangle = Shown.bounds;
  const Screen = Electron()?.screen;
  if (process.platform === 'win32' && Screen?.dipToScreenRect) {
    return Screen.dipToScreenRect(null, Shown.bounds);
  }
  if (process.platform === 'linux' && Screen?.dipToScreenPoint) {
    return {
      ...Screen.dipToScreenPoint({ x, y }),
      width: Math.round(width * Shown.scaleFactor),
      height: Math.round(height * Shown.scaleFactor),
    };
  }
  return { x, y, width, height };
}
