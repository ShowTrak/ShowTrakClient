// ShowTrak Client, as it is uninstalled (Windows).
//
// Before it deletes the app, the uninstaller starts it once more to clear up
// after itself: the shortcuts, as every version did, and the administrator
// helper's scheduled task, which only the helper itself can delete without
// somebody being asked to approve it. The Remote Desktop service, where there is
// one, goes first: it removes itself, and the helper can still do it if that fails.
//
// The uninstaller gives this ten seconds, starting included, and then deletes the
// app whether or not it has finished. So the task has less than that, and an
// uninstall never fails or waits on it.
//
// Nothing of the app may still be running when this process ends: a program that
// is running cannot be deleted, and would be left on the disk.
import { app } from 'electron';

import { HandleSquirrelStartup } from '@showtrak/protocol/electron-main';
import { CreateLogger } from './Modules/Logger';
import { Manager as Elevation } from './Modules/Elevation';
import { Manager as RemoteDesktop } from './Modules/RemoteDesktop';

const HELPER_LIMIT_MS = 7000;
// Of those, so that the helper still has time to remove itself.
const SERVICE_LIMIT_MS = 4000;

const Logger = CreateLogger('Uninstall');

// Electron starts processes of its own, for graphics and the network, that end a
// moment after this one. Neither is needed: they are kept inside this process.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('in-process-gpu');
app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess2');

const ShortcutsRemoved = new Promise<void>((Resolve) => {
  HandleSquirrelStartup({ Quit: Resolve });
});

async function RemoveWhatNeedsRights(): Promise<void> {
  try {
    await RemoteDesktop.RemoveServiceForUninstall(SERVICE_LIMIT_MS);
  } catch (Err) {
    Logger.warn('The desktop service was left behind', String(Err));
  }
  try {
    await Elevation.RemoveForUninstall();
  } catch (Err) {
    Logger.warn('The administrator helper was left behind', String(Err));
  }
}

const HelperRemoved = Promise.race([
  RemoveWhatNeedsRights(),
  new Promise<void>((Resolve) => setTimeout(Resolve, HELPER_LIMIT_MS)),
]);

void Promise.all([ShortcutsRemoved, HelperRemoved]).then(() => {
  // Lets the helper go, whose program is about to be deleted.
  Elevation.Shutdown();
  app.quit();
});
