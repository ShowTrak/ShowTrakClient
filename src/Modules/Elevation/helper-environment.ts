// Where the administrator helper keeps its own files (its log, and the little
// Electron itself writes), settled before anything else in the helper loads.
//
// The helper runs as another account (root) or with other rights (elevated)
// than the client that started it. Left to the usual places it would write
// into the client's own folders: on macOS sudo keeps HOME pointing at the
// user's home, so a root-owned log file would appear exactly where the client
// needs to write its own, and the client could never open it again.
import os from 'os';
import path from 'path';

/** Sets up the process environment; answers the folder that is the helper's. */
export function PrepareHelperEnvironment(
  Platform: NodeJS.Platform = process.platform,
  Env: NodeJS.ProcessEnv = process.env,
  HomeOf: () => string = () => os.userInfo().homedir,
  // Whether this is the app run from source (`electron <folder>`), which is
  // the only place the try-out switch below means anything.
  FromSource = false
): string {
  // Tried out from source as the same account: stay inside wherever that
  // run has been told to keep its files. Never in an installed copy: there the
  // environment is not something to take a folder from.
  if (FromSource && Env.SHOWTRAK_ELEVATION_TEST === 'direct' && Env.APPDATA) {
    Env.APPDATA = path.join(Env.APPDATA, 'AdministratorHelper');
    return Env.APPDATA;
  }
  if (Platform === 'win32') {
    // The same account, elevated: its own corner of the client's folder.
    const Roaming = Env.APPDATA || path.win32.join(HomeOf(), 'AppData', 'Roaming');
    Env.APPDATA = path.win32.join(Roaming, 'ShowTrakClient', 'AdministratorHelper');
    return Env.APPDATA;
  }
  // The home of the account this really runs as, from the user database, not
  // from HOME.
  const Home = HomeOf();
  Env.HOME = Home;
  Env.APPDATA = path.posix.join(
    Home,
    Platform === 'darwin' ? 'Library/Application Support' : '.local/share',
    'ShowTrakClientHelper'
  );
  return Env.APPDATA;
}
