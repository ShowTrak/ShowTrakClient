// The capture host's one window: hidden, never shown, and holding the page that
// captures and compresses the screen (src/UI/js/app/remote-desktop-capture.ts).
import {
  BrowserWindow,
  desktopCapturer,
  session,
  systemPreferences,
  type DesktopCapturerSource,
  type Display,
} from 'electron';
import path from 'path';

import type { FromCapturePage, ToCapturePage } from '../../../UI/types/remote-desktop-capture';
import type { Picture } from './session';
import type { Watcher } from './watcher';

const ROOT = path.join(__dirname, '..', '..', '..');
const PAGE = path.join(ROOT, 'UI', 'remote-desktop-capture.html');
const PRELOAD = path.join(ROOT, 'remote-desktop-preload.js');

/**
 * macOS offers no screen at all while they are asleep, or without the permission to
 * record them, which it can be asked about without a question on the screen.
 */
function WhyNone(Offered: number): string {
  const Asleep =
    process.platform === 'darwin' &&
    Offered === 0 &&
    systemPreferences.getMediaAccessStatus('screen') === 'granted';
  return Asleep ? 'The screen is asleep.' : 'That screen could not be captured';
}

export function OpenPicture(
  Shown: Display,
  Displays: number,
  OpenWatcher: (Tell: (What: 'watching' | 'changed') => void) => Watcher,
  OnMessage: (Message: FromCapturePage) => void
): Picture {
  // In memory only: this app keeps nothing of a session on disk.
  const Session = session.fromPartition('remote-desktop');
  Session.setPermissionRequestHandler((_Contents, Permission, Answer) =>
    Answer(Permission === 'display-capture')
  );
  const Find = async (): Promise<{ Source?: DesktopCapturerSource; Offered: number }> => {
    const Sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 0, height: 0 },
    });
    const Source =
      Sources.find((Entry) => Entry.display_id === String(Shown.id)) ??
      (Displays === 1 && Sources.length === 1 ? Sources[0] : undefined);
    return { Source, Offered: Sources.length };
  };
  // Looked for while the page loads. It is used once, and when this screen is not
  // among them, or it went wrong, there is another look.
  let Early: ReturnType<typeof Find> | null = Find();
  Early.catch(() => {});
  // The page asks for "a screen" and gets this one, with nobody asked.
  Session.setDisplayMediaRequestHandler((_Request, Answer) => {
    const Refuse = (Why: string): void => {
      OnMessage({ t: 'failed', Error: Why });
      Answer({});
    };
    const Looked = Early?.catch(() => null) ?? Promise.resolve(null);
    Early = null;
    Looked.then((Found) => (Found?.Source ? Found : Find()))
      .then(({ Source, Offered }) => {
        if (Source) Answer({ video: Source });
        else Refuse(WhyNone(Offered));
      })
      .catch((Err: unknown) => Refuse(`The screen could not be captured: ${String(Err)}`));
  });

  const Window = new BrowserWindow({
    show: false,
    width: 64,
    height: 64,
    skipTaskbar: true,
    focusable: false,
    webPreferences: {
      session: Session,
      preload: PRELOAD,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Hidden from the start, it would otherwise be slowed down to a crawl.
      backgroundThrottling: false,
      spellcheck: false,
      devTools: false,
    },
  });
  const Contents = Window.webContents;
  Contents.ipc.on('RemoteDesktopCapture', (_Event, Message: FromCapturePage) => {
    if (Message.t === 'watch') Watch.Watch();
    else OnMessage(Message);
  });
  Contents.on('render-process-gone', (_Event, Details) =>
    OnMessage({ t: 'failed', Error: `The capture stopped (${Details.reason})` })
  );
  Window.loadFile(PAGE).catch((Err: unknown) =>
    OnMessage({ t: 'failed', Error: `The capture page did not load: ${String(Err)}` })
  );

  const Send = (Message: ToCapturePage): void => {
    if (!Window.isDestroyed()) Contents.send('RemoteDesktopCapture', Message);
  };
  const Watch = OpenWatcher((What) => Send({ t: What }));
  return {
    Send,
    Close() {
      Watch.End();
      if (!Window.isDestroyed()) Window.destroy();
    },
  };
}
