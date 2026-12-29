// The number a monitor goes by, in one place: Identify paints it on the screen,
// the display report sends it to the server, and Remote Desktop is asked for a
// monitor by it. They have to agree, or an operator who has just read "Screen 2"
// off a monitor is shown another one.
//
// The number is the monitor's place in Electron's own list
// (`screen.getAllDisplays()`), from 1. It moves up when a monitor before it is
// unplugged, so the id Electron gives it goes along with it.

/** The part of Electron's `Display` this needs. */
export interface NumberedDisplay {
  id: number;
}

/** The number of the display at `Index` in Electron's list. */
export function ScreenNumberAt(Index: number): number {
  return Number(Index) + 1;
}

/** Electron's id for a display, as it is sent (`ClientDisplay.SessionID`). */
export function SessionIDOf(Display: NumberedDisplay): string {
  return String(Display.id);
}

/**
 * The display somebody asked for: by its id when they know it, because that
 * stays with the monitor, and by its number otherwise. An id that is not there
 * any more is a monitor that is not: its number may be another one's by now.
 */
export function FindDisplay<T extends NumberedDisplay>(
  Displays: readonly T[],
  Wanted: { ScreenNumber?: unknown; SessionID?: unknown } | null | undefined
): T | null {
  if (!Wanted || typeof Wanted !== 'object') return null;
  if (typeof Wanted.SessionID === 'string' && Wanted.SessionID) {
    return Displays.find((Display) => SessionIDOf(Display) === Wanted.SessionID) ?? null;
  }
  return Displays.find((_Display, Index) => ScreenNumberAt(Index) === Wanted.ScreenNumber) ?? null;
}
