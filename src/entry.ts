// ShowTrak Client - what Electron starts.
//
// One program, four jobs, told apart by the command line before anything else
// is loaded:
//
//   - the client itself (src/main.ts): the tray, the config window, the
//     connection to ShowTrak Server;
//   - its administrator helper (src/helper-main.ts): started by the system
//     with administrator rights when the client asks, to run a script or a
//     Live Terminal with them (see src/Modules/Elevation);
//   - the capture host (src/remote-desktop-host-main.ts): started by the client
//     for the length of one Remote Desktop session, to show the server a
//     monitor of this machine (see src/Modules/RemoteDesktop);
//   - on Windows, clearing up as it is uninstalled (src/uninstall-main.ts).
//
// None of the others may load the client: it would take the client's single
// instance lock, write to its log, and open its tray.
import { GetSquirrelStartupEvent } from '@showtrak/protocol/runtime';
import { IsHelperLaunch } from './Modules/Elevation/wire';
import { IsHostLaunch } from './Modules/RemoteDesktop/launch';

if (IsHelperLaunch(process.argv)) {
  require('./helper-main');
} else if (IsHostLaunch(process.argv)) {
  require('./remote-desktop-host-main');
} else if (GetSquirrelStartupEvent() === 'uninstall') {
  require('./uninstall-main');
} else {
  require('./main');
}
