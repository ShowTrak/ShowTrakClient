// ShowTrak Client's administrator helper - the Electron main process when this
// app is started with --administrator-helper (see src/entry.ts).
//
// The same program as the client, doing one small job: connect back to the
// client that asked for it, and start what it is told to with the rights this
// process was given. No window, no tray, no network; it stops when it has
// nothing left to do (src/Modules/Elevation/helper-process.ts).
//
// The order below matters. Where this process keeps its files is settled
// before anything that writes one is loaded: started as root, it must never
// leave a root-owned file in the folder the client itself writes to.
import { app } from 'electron';
import os from 'os';
import path from 'path';

import { PrepareHelperEnvironment } from './Modules/Elevation/helper-environment';

const HelperData = PrepareHelperEnvironment(
  process.platform,
  process.env,
  () => os.userInfo().homedir,
  !app.isPackaged
);

app.setPath('userData', path.join(HelperData, 'Electron'));
// No window is ever opened, so there is nothing for a GPU process to draw.
app.disableHardwareAcceleration();

import { CreateLogger } from './Modules/Logger';
import { installProcessGuards } from './Modules/ProcessGuards';
import { LoadPty } from './Modules/Terminal/pty-loader';
import { RunHelper } from './Modules/Elevation/helper-process';

installProcessGuards();

const Logger = CreateLogger('AdminHelper');

app.on('window-all-closed', () => {
  // There are no windows; this is not a reason to stop.
});

app
  .whenReady()
  .then(() => {
    // Run from source, the Electron binary shows itself in the macOS Dock.
    if (process.platform === 'darwin' && app.dock) app.dock.hide();
  })
  .catch(() => {});

function Identity(): { Home: string | null; User: string | null; Shell: string | null } {
  try {
    const Info = os.userInfo();
    return {
      Home: Info.homedir || null,
      User: Info.username || null,
      Shell: Info.shell || null,
    };
  } catch {
    return { Home: null, User: null, Shell: null };
  }
}

Logger.log(`Administrator helper starting (process ${process.pid})`);

RunHelper({
  Argv: process.argv,
  Platform: process.platform,
  Env: process.env,
  Stdin: process.stdin,
  Identity: Identity(),
  SpawnPty: (File, Args, Options) => {
    const Load = LoadPty();
    if (!Load.Module) throw new Error(Load.Error || 'The terminal component did not load');
    return Load.Module.spawn(File, Args, Options);
  },
  Log: (Message) => Logger.log(Message),
})
  .then((Code) => app.exit(Code))
  .catch((Err) => {
    Logger.error('Administrator helper failed', Err);
    app.exit(1);
  });
