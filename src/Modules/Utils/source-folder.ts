// Whether this app is run from source, and from which folder.

/** The app's folder when run from source (`electron <folder>`), null once packaged. */
export function SourceFolder(): string | null {
  try {
    const Electron = require('electron') as unknown;
    const App =
      Electron && typeof Electron === 'object'
        ? (Electron as { app?: { isPackaged?: boolean; getAppPath?: () => string } }).app
        : null;
    if (!App || App.isPackaged !== false || typeof App.getAppPath !== 'function') return null;
    return App.getAppPath();
  } catch {
    return null;
  }
}
