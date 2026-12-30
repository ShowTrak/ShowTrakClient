// System tray / menu-bar item.
//
// Owns the Tray instance and its context menu. The tray is the client's ONLY
// affordance on a normal install - the app runs as a background agent with no
// Dock icon and no visible window - so tray creation failing has to degrade to
// something reachable rather than leaving the app running invisibly. main.ts
// still owns that fallback decision (it needs to create a window); this module
// reports whether the tray exists.
//
// The update check (app-updater's checkForUpdatesFromTray) is injected via
// Configure rather than imported, because app-updater.ts also needs the tray (it
// destroys it before quitAndInstall) and importing both ways would be a cycle.

import {
  Menu,
  Tray,
  nativeImage,
  app,
  dialog,
  type MenuItemConstructorOptions,
  type MessageBoxOptions,
} from 'electron';
import fs from 'fs';
import path from 'path';

import { CreateLogger } from '../Modules/Logger';
import { Manager as AppDataManager } from '../Modules/AppData';
import { Manager as ScriptManager } from '../Modules/ScriptManager';
import { Manager as Terminal } from '../Modules/Terminal';
import { Manager as RemoteDesktop } from '../Modules/RemoteDesktop';
import { Manager as Elevation, NO_PROMPT_ERROR } from '../Modules/Elevation';
import { ErrorMessage } from '../Modules/Utils';
import {
  dismissMainWindow,
  getMainWindow,
  hasMainWindow,
  isAppQuitRequested,
  openConfigureWindow,
} from './app-window';

const Logger = CreateLogger('Tray');

let tray: Tray | null = null;
let onCheckForUpdates: (() => Promise<void> | void) | null = null;

interface TrayOptions {
  // Invoked by the "Check for Updates" item. Injected to avoid a tray <-> updater
  // import cycle.
  onCheckForUpdates: () => Promise<void> | void;
}

function Configure(options: TrayOptions): void {
  onCheckForUpdates = options.onCheckForUpdates;
}

// Resolve the tray image. Validate candidates and return the first usable one
// so we never create an invisible tray item on macOS.
function getTrayImage() {
  const candidates =
    process.platform === 'win32'
      ? [path.join(__dirname, '..', 'images', 'icon.ico')]
      : [
          path.join(__dirname, '..', 'images', 'trayTemplate.png'),
          path.join(__dirname, '..', 'images', 'icon.png'),
        ];
  const loaderOrder = process.platform === 'win32' ? ['path', 'buffer'] : ['buffer', 'path'];

  for (const iconPath of candidates) {
    try {
      if (!fs.existsSync(iconPath)) continue;

      let image = null;
      for (const loader of loaderOrder) {
        try {
          image =
            loader === 'path'
              ? nativeImage.createFromPath(iconPath)
              : nativeImage.createFromBuffer(fs.readFileSync(iconPath));
        } catch {
          image = null;
        }
        if (image && !image.isEmpty()) break;
      }
      if (!image || image.isEmpty()) continue;

      if (process.platform === 'darwin') {
        const macImage = image.resize({ width: 18, height: 18 });
        // Only mark explicit template assets as template images.
        if (path.basename(iconPath).toLowerCase().includes('template')) {
          macImage.setTemplateImage(true);
        }
        Logger.log('Tray image selected', iconPath);
        return macImage;
      }

      Logger.log('Tray image selected', iconPath);
      return image;
    } catch (Err) {
      Logger.debug(`Tray image candidate ${iconPath} failed to load`, String(Err));
    }
  }

  Logger.warn('No valid tray image candidates found', candidates.join(', '));
  return nativeImage.createEmpty();
}

function buildTrayScriptMenuItems(): MenuItemConstructorOptions[] {
  const ScriptEntries = ScriptManager.GetTrayScriptEntries();
  if (!ScriptEntries.length) {
    return [{ label: 'No scripts available', enabled: false }];
  }

  return ScriptEntries.map(({ Script, Enabled }) => {
    const ScriptLabel = String(
      (Script && Script.Name) || (Script && Script.ID) || 'Unnamed Script'
    );
    return {
      label: ScriptLabel,
      enabled: Enabled,
      click: async () => {
        if (!Enabled || !Script || !Script.ID) return;
        await runScriptFromTray(Script.ID, ScriptLabel);
      },
    };
  });
}

// A script that could not be started is said in a box: whoever clicked it is
// standing here waiting for it. One that did start says nothing when it fails,
// as that can be long after they have gone and the show is on the screen.
async function runScriptFromTray(ScriptID: string, ScriptLabel: string): Promise<void> {
  const { Error: Reason, Started } = await ScriptManager.RunHere('tray', ScriptID);
  if (Reason === null) return;
  Logger.warn('Tray script execution failed', {
    scriptId: ScriptID,
    scriptName: ScriptLabel,
    reason: Reason,
  });
  if (Started || isAppQuitRequested()) return;
  await askFromTray({
    type: 'warning',
    title: 'Run Script',
    message: `"${ScriptLabel}" was not run.`,
    detail: Reason,
    buttons: ['OK'],
    noLink: true,
  });
}

// While the server has a terminal open on this machine, the menu says so and
// lets whoever is sitting at it end the session.
function buildTrayTerminalMenuItems(): MenuItemConstructorOptions[] {
  if (Terminal.ActiveCount() === 0) return [];
  return [
    { label: 'Live Terminal session open', enabled: false },
    {
      label: 'End Terminal Session',
      click: () => {
        Terminal.CloseAll('ended-on-client');
      },
    },
    { type: 'separator' },
  ];
}

// The same while the server is looking at this machine's screen.
function buildTrayRemoteDesktopMenuItems(): MenuItemConstructorOptions[] {
  if (RemoteDesktop.ActiveCount() === 0) return [];
  return [
    { label: 'Remote Desktop session open', enabled: false },
    {
      label: 'End Remote Desktop Session',
      click: () => {
        RemoteDesktop.CloseAll('ended-on-client');
      },
    },
    { type: 'separator' },
  ];
}

// Ask somebody who picked a tray item something, and answer with the button.
//
// On macOS a question that belongs to no window stops this whole app until it is
// answered: the machine would be offline in ShowTrak Server, with no script run
// and nothing reported, for as long as the box stood there. Asked on the config
// window it stops nothing. A window opened only to ask goes again afterwards,
// unless `Stay` names the tab that shows what comes of the answer.
async function askFromTray(Options: MessageBoxOptions, Stay?: 'access'): Promise<number> {
  if (process.platform !== 'darwin') return (await dialog.showMessageBox(Options)).response;
  const WasOpen = hasMainWindow() && getMainWindow()?.isVisible() === true;
  openConfigureWindow(Stay);
  // The client is not the app in front: without this the window can open behind
  // whatever is.
  app.focus({ steal: true });
  const Window = getMainWindow();
  if (!Window) return (await dialog.showMessageBox(Options)).response;
  const { response } = await dialog.showMessageBox(Window, Options);
  if (!WasOpen && !Stay) dismissMainWindow();
  return response;
}

// Said before anybody installs from the tray, as the config window says it
// next to its own Install button: installing changes how well the machine
// itself is protected.
const ELEVATION_INSTALL_CONSEQUENCE =
  'With the helper installed, ShowTrak Server can run scripts and Live Terminal sessions as administrator on this machine, control its services and applications, and reach every file, without anybody being asked, over an encrypted connection only. Any program running as this user account can then also get administrator rights without a password.';

// Only ever started by somebody choosing the tray item at this machine, never
// by the app itself: the system's own approval prompt follows, and any failure
// is said in a box, because whoever clicked is waiting for an answer.
async function installElevationFromTray(): Promise<void> {
  const Answer = await askFromTray(
    {
      type: 'question',
      title: 'Install Administrator Helper',
      message: 'Install the administrator helper?',
      detail: `${ELEVATION_INSTALL_CONSEQUENCE}\n\nThis machine will ask for administrator approval next.`,
      buttons: ['Install', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    },
    'access'
  );
  if (Answer !== 0) return;
  try {
    await Elevation.Install();
    Logger.log('Administrator helper installed from the tray menu');
  } catch (Err) {
    const Reason = ErrorMessage(Err, 'It was not installed.');
    // Nothing here can ask for approval, and the reason says to run a command: it
    // is shown under it, and then in the config window, where it can be copied.
    const Command = Reason === NO_PROMPT_ERROR ? Elevation.Status().ManualCommand : null;
    Logger.warn('Installing the administrator helper from the tray menu failed', Reason);
    await askFromTray(
      {
        type: 'warning',
        title: 'Install Administrator Helper',
        message: 'The administrator helper was not installed.',
        detail: Command ? `${Reason}\n\n${Command}` : Reason,
        buttons: ['OK'],
        noLink: true,
      },
      'access'
    );
    if (Command) openConfigureWindow('access');
  }
}

let StopQuestionOpen = false;

// The same question the config window asks, with Cancel as the default: the item
// sits next to others that are safe to click, and quitting takes the machine
// off the show.
async function stopServiceFromTray(): Promise<void> {
  if (StopQuestionOpen) return;
  StopQuestionOpen = true;
  try {
    const Answer = await askFromTray({
      type: 'question',
      title: 'Stop Service',
      message: 'Stop ShowTrak Client?',
      detail:
        'This machine shows as offline in ShowTrak Server, and cannot be controlled from it, until ShowTrak Client is started again.',
      buttons: ['Stop Service', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (Answer === 0) app.quit();
  } finally {
    StopQuestionOpen = false;
  }
}

// Where running as administrator stands on this machine: a line to read when
// there is nothing to do, or the item that installs the helper when there is.
// Removing it stays in the config window, beside what that changes.
function buildTrayElevationMenuItems(): MenuItemConstructorOptions[] {
  const Status = Elevation.Status();
  const Line = (Text: string): MenuItemConstructorOptions[] => [
    { label: `Administrator Helper: ${Text}`, enabled: false },
  ];
  if (Status.Mode === 'native') return Line('Not needed, running as administrator');
  if (Status.Busy) return Line('Waiting for approval...');
  if (Status.Mode === 'helper') {
    return Line(Elevation.StartFailing() ? 'Installed, not starting' : 'Installed');
  }
  if (Status.CanInstall) {
    return [
      {
        label: 'Install Administrator Helper...',
        click: () => {
          void installElevationFromTray();
        },
      },
    ];
  }
  // No prompt this app can raise here, but a command somebody can run as
  // administrator: the config window shows it, ready to copy.
  if (Status.ManualCommand) {
    return [
      {
        label: 'Install Administrator Helper...',
        click: () => {
          openConfigureWindow('access');
        },
      },
    ];
  }
  if (!Elevation.Checked()) return Line('Checking...');
  // Why not (a Windows account that is no administrator, say) is shown on
  // hover where the system shows menu tooltips, and in the config window.
  return [
    {
      label: 'Administrator Helper: Not available',
      enabled: false,
      ...(Status.Detail ? { toolTip: Status.Detail } : {}),
    },
  ];
}

function buildTrayContextMenuTemplate(): MenuItemConstructorOptions[] {
  return [
    ...buildTrayTerminalMenuItems(),
    ...buildTrayRemoteDesktopMenuItems(),
    {
      label: 'Configure',
      click: async () => {
        openConfigureWindow();
      },
    },
    {
      label: 'Run Script',
      submenu: buildTrayScriptMenuItems(),
    },
    ...buildTrayElevationMenuItems(),
    {
      label: 'Open Logs Folder',
      click: async () => {
        const Opened = AppDataManager.OpenFolder(AppDataManager.GetLogsDirectory());
        if (!Opened) {
          Logger.warn('Failed to open logs folder from tray menu');
        }
      },
    },
    {
      type: 'separator',
    },
    {
      label: 'Stop Service...',
      click: stopServiceFromTray,
    },
    {
      label: 'Check for Updates',
      click: async () => {
        if (onCheckForUpdates) await onCheckForUpdates();
      },
    },
  ];
}

// Rebuild the context menu. Called on creation and whenever the script catalog
// changes, so the "Run Script" submenu reflects what is actually deployed.
function refreshTrayContextMenu(): void {
  if (!tray) return;
  try {
    tray.setContextMenu(Menu.buildFromTemplate(buildTrayContextMenuTemplate()));
  } catch (Err) {
    Logger.warn('Failed to refresh tray context menu', String(Err));
  }
}

// Create the tray icon and its menu.
//
// Returns false when no tray could be created - reliable on Windows and macOS,
// but varies across Linux desktops. main.ts uses that to fall back to a
// minimized window so the app stays reachable.
function createTray(): boolean {
  try {
    const trayImage = getTrayImage();
    if (!trayImage || trayImage.isEmpty()) {
      throw new Error('No valid tray image found');
    }
    tray = new Tray(trayImage);
    Logger.log('Tray created successfully');
  } catch (Err) {
    tray = null;
    Logger.warn('System tray unavailable, falling back to minimized window', String(Err));
    return false;
  }

  // No setTitle: text next to the icon makes the item so wide that macOS hides
  // it, without a word, on a Mac with a notch or a full menu bar.
  tray.setToolTip(TRAY_TOOLTIP);
  refreshTrayContextMenu();
  tray.setIgnoreDoubleClickEvents(true);
  return true;
}

const TRAY_TOOLTIP = 'ShowTrak Client Service';

// The sessions the server has open here, as the tooltip names them.
const openSessions = new Set<'Live Terminal' | 'Remote Desktop'>();

// The tooltip says so while the server has a terminal open here.
function setTrayTerminalActive(Active: boolean): void {
  noteTraySession('Live Terminal', Active);
}

// ...or is looking at the screen.
function setTrayRemoteDesktopActive(Active: boolean): void {
  noteTraySession('Remote Desktop', Active);
}

function noteTraySession(Name: 'Live Terminal' | 'Remote Desktop', Active: boolean): void {
  if (Active) openSessions.add(Name);
  else openSessions.delete(Name);
  if (!tray) return;
  try {
    tray.setToolTip(
      [TRAY_TOOLTIP, ...[...openSessions].map((Open) => `${Open} session open`)].join(' - ')
    );
  } catch (Err) {
    Logger.warn('Failed to update the tray tooltip', String(Err));
  }
}

function hasTray(): boolean {
  return !!tray;
}

// Tear the tray down. Called before quitAndInstall so the installer is not
// racing a live menu-bar item.
function destroyTray(): void {
  if (!tray) return;
  tray.destroy();
  tray = null;
}

export {
  Configure,
  buildTrayContextMenuTemplate,
  buildTrayElevationMenuItems,
  buildTrayScriptMenuItems,
  createTray,
  destroyTray,
  getTrayImage,
  hasTray,
  refreshTrayContextMenu,
  setTrayRemoteDesktopActive,
  setTrayTerminalActive,
};
