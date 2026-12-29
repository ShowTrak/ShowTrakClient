// What the guided setup of Remote Desktop does on macOS: ask for a permission, open
// the page where it is given, take a picture to see that it works, and restart this
// app. Only ever on a click in the config window. Loaded on first use.
import { app, desktopCapturer, shell, systemPreferences } from 'electron';

import type { RemoteDesktopPermission } from '@showtrak/protocol/client';
import { CreateLogger } from '../Logger';
import { TakeStill } from './still';

const Logger = CreateLogger('RemoteDesktop');

const PAGES: Record<RemoteDesktopPermission, string> = {
  'screen-recording': 'Privacy_ScreenCapture',
  // From macOS 27.3 this one opens System & App Protection Override, which is where
  // the permission moved to for everything but assistive apps.
  accessibility: 'Privacy_Accessibility',
};
// It may put another question up over the picture, for somebody to answer.
const PICTURE_LIMIT_MS = 15_000;

/** Whether macOS has been asked for the screen since this app started. */
let Asked = false;

/**
 * Bring somebody to the page of System Settings where a permission is given, with
 * this app in its list.
 *
 * For the screen macOS has to be asked for that, and puts up a message with a button
 * that opens the page. So the first time that is all: opening it from here as well
 * makes System Settings start twice at once, and end up somewhere else. macOS does
 * not say whether it showed the message, which it does once; asked again, this opens
 * the page itself. For Accessibility a look at the permission is enough to be listed.
 */
export async function OpenPermission(Permission: RemoteDesktopPermission): Promise<void> {
  if (Permission === 'accessibility') {
    systemPreferences.isTrustedAccessibilityClient(false);
  } else if (!Asked) {
    Asked = true;
    // Without the permission Electron asks for it and gives up at once.
    await desktopCapturer
      .getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      .catch(() => []);
    return;
  }
  await shell.openExternal(
    `x-apple.systempreferences:com.apple.preference.security?${PAGES[Permission]}`
  );
}

/** Take one small picture of a monitor and throw it away. Rejects when there is none. */
export async function TestPicture(DisplayID: string): Promise<void> {
  let Limit: NodeJS.Timeout | undefined;
  const TooLong = new Promise<never>((_Resolve, Reject) => {
    Limit = setTimeout(() => Reject(new Error('macOS did not answer')), PICTURE_LIMIT_MS);
  });
  try {
    const Result = await Promise.race([
      TakeStill({}, DisplayID, (Options) => desktopCapturer.getSources(Options)),
      TooLong,
    ]);
    if (!Result.Ok) throw new Error(Result.Error);
  } finally {
    clearTimeout(Limit);
  }
}

export function Restart(): void {
  Logger.log('Restarting for the setup of Remote Desktop');
  app.relaunch();
  app.quit();
}
