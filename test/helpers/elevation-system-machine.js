const assert = require('node:assert/strict');
const path = require('node:path');

// A machine for the elevation-system*.test.js files (src/Modules/Elevation/
// system.ts) that exists only in the test: `createMachine` answers every
// program it is asked to run from a table (`sudo`, `windows`, `program`,
// `either`), so nothing reaches sudo, Task Scheduler, osascript, pkexec or
// PowerShell. With it, the macOS, Linux and Windows machines the tests run on,
// and what whoami prints on Windows.

const FIVE_MINUTES = 5 * 60 * 1000;
const SUDO = '/usr/bin/sudo';

const MAC = {
  Platform: 'darwin',
  ExecPath: '/Applications/ShowTrak Client.app/Contents/MacOS/ShowTrak Client',
  Uid: 501,
  HomeDirectory: '/Users/op',
  ProfileDirectory: '/Users/op/Library/Application Support/ShowTrakClient/Profile',
  Existing: [SUDO],
};

const LINUX = {
  Platform: 'linux',
  ExecPath: '/opt/ShowTrak Client/showtrak-client',
  Uid: 1000,
  HomeDirectory: '/home/op',
  ProfileDirectory: '/home/op/.config/ShowTrakClient/Profile',
  Existing: [SUDO, '/usr/bin/pkexec'],
};

// An installed copy: each version in its own folder, with the small program
// beside them that starts the newest. The client's files are on another drive,
// in a folder with a space in its name.
const WINDOWS_STUB = 'C:\\Users\\op\\AppData\\Local\\ShowTrakClient\\ShowTrak Client.exe';
const WINDOWS = {
  Platform: 'win32',
  // The machine's own name, as `whoami` puts it before the account's (WHO).
  Env: { SystemRoot: 'C:\\Windows', COMPUTERNAME: 'STAGE-PC' },
  ExecPath: 'C:\\Users\\op\\AppData\\Local\\ShowTrakClient\\app-3.32.0\\ShowTrak Client.exe',
  Uid: null,
  HomeDirectory: 'C:\\Users\\op',
  ProfileDirectory: 'D:\\Show Data\\ShowTrakClient\\Profile',
  Existing: [WINDOWS_STUB],
};
const WHOAMI = 'C:\\Windows\\System32\\whoami.exe';
const SCHTASKS = 'C:\\Windows\\System32\\schtasks.exe';
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

const SID = 'S-1-5-21-1004336348-1177238915-682003330-1001';
// `whoami /user /fo csv /nh`
const WHO = `"stage-pc\\op","${SID}"\r\n`;
// `whoami /groups /fo csv /nh`: a standard account, an administrator who is
// not running elevated, and one who is.
const GROUP_EVERYONE =
  '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"';
const LABEL_MEDIUM = '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""';
const LABEL_HIGH = '"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""';
const GROUPS_STANDARD = [
  GROUP_EVERYONE,
  '"BUILTIN\\Users","Alias","S-1-5-32-545","Mandatory group, Enabled by default, Enabled group"',
  LABEL_MEDIUM,
  '',
].join('\r\n');
const GROUPS_ADMINISTRATOR = [
  GROUP_EVERYONE,
  '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"',
  LABEL_MEDIUM,
  '',
].join('\r\n');
const GROUPS_ELEVATED = [
  GROUP_EVERYONE,
  '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Mandatory group, Enabled by default, Enabled group, Group owner"',
  LABEL_HIGH,
  '',
].join('\r\n');

// A machine that exists only here. `Answer(File, Args)` says what a program
// prints and how it ends; anything it leaves unanswered fails, as a program
// that is not there or says no would.
//
// Which sudo it is (`sudo --version`) is answered here and kept apart from
// `Calls`: it is asked only when a rule has a space to write, asks nothing of
// sudo's rules, and would otherwise be in the way of every list of calls below.
function createMachine(Overrides = {}, Answer = () => null) {
  const { Existing = [], SudoVersion = 'Sudo version 1.9.17p2\n', ...Rest } = Overrides;
  const Present = new Set(Existing);
  const Calls = [];
  const Written = [];
  const Asked = [];
  const Versions = [];
  const Facts = {
    Platform: 'linux',
    Env: {},
    ExecPath: '/opt/showtrak-client',
    AppPath: null,
    Uid: 1000,
    HomeDirectory: '/home/op',
    ProfileDirectory: '/home/op/profile',
    Exists: (File) => {
      Asked.push(File);
      return Present.has(File);
    },
    WriteFile: (File, Contents, Mode) => {
      Written.push({ File, Contents, Mode });
    },
    Run: async (File, Args, TimeoutMs) => {
      if (path.posix.basename(File) === 'sudo' && Args.length === 1 && Args[0] === '--version') {
        Versions.push(File);
        return { Code: 0, Stdout: SudoVersion, Stderr: '' };
      }
      Calls.push({ File, Args, TimeoutMs });
      return { Code: 1, Stdout: '', Stderr: '', ...Answer(File, Args) };
    },
    ...Rest,
  };
  return { Facts, Calls, Written, Asked, Versions };
}

// The first of several tables that has an answer.
function either(...Answers) {
  return (File, Args) => {
    for (const Answer of Answers) {
      const Result = Answer(File, Args);
      if (Result) return Result;
    }
    return null;
  };
}

// sudo, asked the two things the probe asks: may this account start this
// command (`-l`), and may it start anything at all (`true`), without a password?
//
// `Listing`: what `sudo -l` prints for an administrator's account that has some
// rule needing no password. sudo then also says of any command that it is
// allowed, without asking for the password that running it would take.
function sudo({ Rule = false, Everything = false, Listing = null } = {}) {
  const Refused = { Code: 1, Stderr: 'sudo: a password is required\n' };
  let Command = '';
  return (File, Args) => {
    if (path.posix.basename(File) !== 'sudo') return null;
    if (Args.includes('-l')) {
      if (!Rule && !Everything && Listing === null) return Refused;
      if (Args.includes('--')) {
        Command = Args.slice(Args.indexOf('--') + 1).join(' ');
        return { Code: 0, Stdout: `${Command}\n` };
      }
      return { Code: 0, Stdout: Listing ?? listedAs(Command.replace(/ (?!-)/g, '\\ ')) };
    }
    return Everything ? { Code: 0 } : Refused;
  };
}

// One program, by the name of its file, answering whatever it is asked.
function program(Name, Result) {
  return (File) => (path.win32.basename(File).toLowerCase() === Name ? Result : null);
}

// Windows: whoami, and Task Scheduler by what it is asked to do.
function windows({ Who = WHO, Groups = GROUPS_ADMINISTRATOR, Tasks = {} } = {}) {
  return (File, Args) => {
    const Name = path.win32.basename(File).toLowerCase();
    if (Name === 'whoami.exe') {
      return { Code: 0, Stdout: Args[0] === '/user' ? Who : Groups };
    }
    if (Name === 'schtasks.exe') return Tasks[Args[0]] ?? null;
    return null;
  };
}

const NO_SUCH_TASK = {
  Code: 1,
  Stderr: 'ERROR: The system cannot find the file specified.\r\n',
};

function assertProbe(Probe, Expected, Detail) {
  const { Detail: Said, ManualCommand, ...Flags } = Probe;
  assert.deepEqual(Flags, Expected, Said);
  assert.match(Said, Detail);
  return ManualCommand;
}

const NOT_AVAILABLE = { Installed: false, CanInstall: false, CanRemove: false };
const INSTALLABLE = { Installed: false, CanInstall: true, CanRemove: false };
const INSTALLED = { Installed: true, CanInstall: false, CanRemove: true };

const argumentsOf = (Calls) => Calls.map((Call) => [Call.File, ...Call.Args]);
const writtenTo = (Written, File) => Written.find((Entry) => Entry.File === File);

// What `sudo -l` prints for an account with that one rule besides its own right
// to run anything with a password.
function listedAs(Rule) {
  return [
    'User tk may run the following commands on studio:',
    '    (ALL) ALL',
    `    (root) NOPASSWD: ${Rule}`,
    '',
  ].join('\n');
}

module.exports = {
  FIVE_MINUTES,
  GROUPS_ADMINISTRATOR,
  GROUPS_ELEVATED,
  GROUPS_STANDARD,
  INSTALLABLE,
  INSTALLED,
  LINUX,
  MAC,
  NOT_AVAILABLE,
  NO_SUCH_TASK,
  POWERSHELL,
  SCHTASKS,
  SID,
  SUDO,
  WHOAMI,
  WINDOWS,
  WINDOWS_STUB,
  argumentsOf,
  assertProbe,
  createMachine,
  listedAs,
  either,
  program,
  sudo,
  windows,
  writtenTo,
};
