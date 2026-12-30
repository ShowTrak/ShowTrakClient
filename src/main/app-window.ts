// Config-window ownership for the Electron main process.
//
// main.ts used to hold `mainWindow` and `appQuitRequested` as module-local `let`s,
// which meant every IPC handler, broadcast subscriber and updater step that
// needed to guard against window teardown had to live inside the same
// 1,600-line closure. Putting the window behind get/set/has accessors lets the
// decomposed modules share it without threading a `deps` object through
// everything.
//
// Mirrors ShowTrakServer's src/main/app-window.ts.

import { app, BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';
import path from 'path';

import { applyWindowSecurityGuards } from '@showtrak/protocol/electron-main';

import { CreateLogger } from '../Modules/Logger';
import { Manager as RemoteDesktop } from '../Modules/RemoteDesktop';

const Logger = CreateLogger('AppWindow');

// Shared by the config window AND both overlay windows (IdentifyOverlay,
// LaunchCountdownOverlay are Configure()d with it), so it lives here rather than
// in main.ts - every window this app opens must be sandboxed and
// context-isolated, and that should be stated in one place.
const BASE_WEB_PREFERENCES = Object.freeze({
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webSecurity: true,
  // Nothing these windows show needs a spellchecker, and enabling it makes
  // Chromium fetch Hunspell dictionaries - a request that can only fail, slowly,
  // on the air-gapped show networks this client usually lives on.
  spellcheck: false,
});

// The live config window, or null before creation / after teardown.
let mainWindow: BrowserWindow | null = null;

// Distinguishes "the app is really shutting down" from "the user closed the
// window", which hides to tray instead. Written by the before-quit handler and
// by the updater immediately before quitAndInstall; read by the close handler.
let appQuitRequested = false;

// Whether dismissing the window destroys it (tray mode: the tray reopens a fresh
// one) or only hides it (the no-tray fallback, where a hidden window is the only
// way back). A hidden window used to be kept for the life of the process - a
// renderer of ~40-80 MB, idle, from the first time anyone opened the settings.
// Reopening is cheap: the renderer asks for its whole first frame ('Loaded'),
// so nothing pushed while it was closed is lost.
let destroyOnDismiss = false;

function setDestroyOnDismiss(value: boolean): void {
  destroyOnDismiss = value;
}

// Whether this app has finished starting, and can answer what the window asks.
let started = false;

/** From now on opening the app again opens the window. */
function markStarted(): void {
  started = true;
}

/** Put the window away: destroyed in tray mode, hidden otherwise. */
function dismissMainWindow(): void {
  const Window = mainWindow;
  if (!Window || Window.isDestroyed()) return;
  // Closed in the middle of setting up Remote Desktop: the window is not to open
  // by itself for that after the next start.
  RemoteDesktop.EndSetup();
  try {
    Window.hide();
  } catch {
    Logger.debug('Window hide failed; window is already gone');
  }
  if (!destroyOnDismiss) return;
  // Not synchronously: this is often reached from the window's own close event
  // or IPC call, and tearing the webContents down inside either is asking for a
  // use-after-destroy.
  setImmediate(() => {
    if (!Window.isDestroyed()) Window.destroy();
  });
}

function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

// True when a usable (non-destroyed) window exists. The canonical guard before
// any webContents access.
function hasMainWindow(): boolean {
  return !!mainWindow && !mainWindow.isDestroyed();
}

function isAppQuitRequested(): boolean {
  return appQuitRequested;
}

function setAppQuitRequested(value: boolean): void {
  appQuitRequested = value;
}

// Resolve the window icon for the current platform. Electron uses .ico on
// Windows and prefers .png elsewhere; the .icns is only used by the packager.
function getWindowIconPath(): string {
  const iconName = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  return path.join(__dirname, '..', 'images', iconName);
}

// The tabs of the config window somebody can be sent straight to: TAB_<NAME> in
// src/UI/index.html, opened by the renderer from the page's hash (js/app/lib/tabs.ts).
type ConfigTab = 'access' | 'updates';

const CONFIG_PAGE = path.join(__dirname, '..', 'UI', 'index.html');

// The page draws the title bar (.titlebar in src/UI/index.css) and the system
// draws its own window buttons over it: always on macOS, and through the overlay
// on Windows and Linux, which otherwise get none at all with a hidden title bar.
// A pixel short of the page's 32, which leaves its bottom line showing.
const WINDOW_BUTTONS_HEIGHT = 31;
const WINDOW_CHROME: BrowserWindowConstructorOptions =
  process.platform === 'darwin'
    ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 12, y: 10 } }
    : {
        titleBarStyle: 'hidden',
        titleBarOverlay: {
          color: '#04191f',
          symbolColor: '#d5e0e3',
          height: WINDOW_BUTTONS_HEIGHT,
        },
      };

function createMainWindow(tab?: ConfigTab): BrowserWindow {
  mainWindow = new BrowserWindow({
    show: false,
    backgroundColor: '#03161c',
    width: 600,
    height: 510,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    webPreferences: {
      ...BASE_WEB_PREFERENCES,
      preload: path.join(__dirname, '..', 'preload.js'),
      devTools: !app.isPackaged,
    },
    icon: getWindowIconPath(),
    frame: true,
    ...WINDOW_CHROME,
  });

  const Window = mainWindow;
  loadConfigPage(Window, tab);
  applyWindowSecurityGuards(Window);

  // Keep explicit app shutdown behavior separate from native window close
  // events so external window lifecycle changes do not unexpectedly hide the
  // client window.
  Window.on('close', (event) => {
    if (appQuitRequested) return;
    event.preventDefault();

    // On macOS only somebody closing the window sends this event, and the close
    // button works on a window behind another app without focusing it first.
    const isUserInitiatedClose =
      process.platform === 'darwin' ||
      BrowserWindow.getFocusedWindow() === Window ||
      (typeof Window.isFocused === 'function' && Window.isFocused());

    // Only put the window away when the user closes the active client window.
    // Ignore non-user/native side-effect close events so connection/service
    // transitions cannot collapse the UI unexpectedly.
    if (isUserInitiatedClose) dismissMainWindow();
  });

  // Somebody coming back from System Settings may have allowed something there,
  // and nothing else would say so.
  Window.on('focus', () => RemoteDesktop.Refresh());

  Window.on('closed', () => {
    mainWindow = null;
  });

  return Window;
}

// Load the page, or in a window that already has it only change its hash: the
// page stays as it is and opens the tab asked for.
function loadConfigPage(Window: BrowserWindow, tab?: ConfigTab): void {
  Promise.resolve(Window.loadFile(CONFIG_PAGE, tab ? { hash: tab } : undefined)).catch((Err) => {
    Logger.debug('The config page did not finish loading', String(Err));
  });
}

// Surface the config GUI, creating the window if it does not exist yet, on `tab`
// when whoever asked is after something on it.
function openConfigureWindow(tab?: ConfigTab): void {
  if (!hasMainWindow()) createMainWindow(tab);
  else if (tab && mainWindow) loadConfigPage(mainWindow, tab);
  const Window = mainWindow;
  if (!Window || Window.isDestroyed()) return;

  try {
    if (Window.isMinimized()) {
      Window.restore();
    }
    Window.show();
    Window.focus();
  } catch (Err) {
    Logger.warn('Failed to surface the config window', String(Err));
  }
}

/**
 * The app was opened again while it runs. Not before it has started: the window
 * asks for all it shows once, and got no answer yet. It then said "Pending
 * Adoption" on an adopted client and left the setup of Remote Desktop where it was
 * (3.32.1-beta10), since that is how macOS starts an app after its own
 * "Quit & Reopen". Nobody has asked for a window by then: the setup opens its own.
 */
function reopenConfigureWindow(): void {
  if (started) openConfigureWindow();
  else Logger.log('Opened again while starting; the config window stays closed');
}

// Relax the close guard so quitAndInstall is not intercepted by hide-to-tray.
function removeCloseGuard(): void {
  if (hasMainWindow()) {
    mainWindow?.removeAllListeners('close');
  }
}

export {
  BASE_WEB_PREFERENCES,
  createMainWindow,
  dismissMainWindow,
  getMainWindow,
  getWindowIconPath,
  hasMainWindow,
  isAppQuitRequested,
  markStarted,
  openConfigureWindow,
  removeCloseGuard,
  reopenConfigureWindow,
  setAppQuitRequested,
  setDestroyOnDismiss,
};
