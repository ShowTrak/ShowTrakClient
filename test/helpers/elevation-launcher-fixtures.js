const path = require('node:path');

// What the elevation-launcher*.test.js files (src/Modules/Elevation/launcher.ts)
// build their command lines from: the flag that makes the app its own
// administrator helper, where the app is installed on each system, the note the
// helper reads on Windows, and `command`, the helper's command line for a
// machine made for the test.

const { HelperCommandFor } = require(
  path.join(__dirname, '..', '..', 'dist', 'Modules', 'Elevation', 'launcher.js')
);

const FLAG = '--administrator-helper';

const MAC_APP = '/Applications/ShowTrak Client.app/Contents/MacOS/ShowTrak Client';
const LINUX_APP = '/opt/ShowTrak Client/showtrak-client';
const SQUIRREL_APP =
  'C:\\Users\\op\\AppData\\Local\\ShowTrakClient\\app-3.32.0\\ShowTrakClient.exe';
const SQUIRREL_STUB = 'C:\\Users\\op\\AppData\\Local\\ShowTrakClient\\ShowTrakClient.exe';
const NOTE = 'C:\\Users\\op\\AppData\\Roaming\\ShowTrakClient\\Profile\\AdministratorHelper.json';

const command = (overrides) =>
  HelperCommandFor({
    Platform: 'linux',
    ExecPath: LINUX_APP,
    AppPath: null,
    RendezvousFile: null,
    Exists: () => false,
    ...overrides,
  });
// A machine with just these files on it.
const having = (...Files) => ({ Exists: (File) => Files.includes(File) });

module.exports = {
  FLAG,
  LINUX_APP,
  MAC_APP,
  NOTE,
  SQUIRREL_APP,
  SQUIRREL_STUB,
  command,
  having,
};
