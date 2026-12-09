const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Terminal/shells.ts: which shells a machine offers a Live
// Terminal, and what each is started with.

const {
  DescribeShell,
  ELEVATED_SHELL_ID,
  ListShells,
  LoginArgsFor,
  ParseRegisteredShells,
  PickShell,
  ShellEnvironmentFor,
} = require(path.join(__dirname, '..', 'dist', 'Modules', 'Terminal', 'shells.js'));

const machine = (overrides) => ({
  Platform: 'linux',
  Env: {},
  LoginShell: null,
  Exists: () => true,
  ...overrides,
});
// A machine with just these files on it.
const having = (...Files) => ({ Exists: (File) => Files.includes(File) });
const ids = (Shells) => Shells.map((Shell) => Shell.ID);

test('macOS offers the login shell first, then the other shells it comes with', () => {
  const Shells = ListShells(
    machine({
      Platform: 'darwin',
      LoginShell: '/bin/zsh',
      Registered: [
        '/bin/bash',
        '/bin/csh',
        '/bin/dash',
        '/bin/ksh',
        '/bin/sh',
        '/bin/tcsh',
        '/bin/zsh',
      ],
      ...having(
        '/bin/bash',
        '/bin/csh',
        '/bin/dash',
        '/bin/ksh',
        '/bin/sh',
        '/bin/tcsh',
        '/bin/zsh'
      ),
    })
  );
  assert.deepEqual(
    Shells.map((Shell) => [Shell.ID, Shell.File, Shell.Args]),
    [
      ['zsh', '/bin/zsh', ['-l']],
      ['bash', '/bin/bash', ['-l']],
      ['csh', '/bin/csh', ['-l']],
      ['dash', '/bin/dash', ['-l']],
      ['ksh', '/bin/ksh', ['-l']],
      ['sh', '/bin/sh', ['-l']],
      ['tcsh', '/bin/tcsh', ['-l']],
    ]
  );
});

test('a login shell outside the standard ones leads, and each shell is listed once', () => {
  const Shells = ListShells(
    machine({
      LoginShell: '/usr/bin/fish',
      Env: { SHELL: '/bin/bash' },
      Registered: ['/bin/sh', '/bin/bash', '/usr/bin/bash', '/usr/bin/fish'],
      ...having('/usr/bin/fish', '/bin/bash', '/usr/bin/bash', '/bin/sh', '/bin/zsh'),
    })
  );
  assert.deepEqual(ids(Shells), ['fish', 'bash', 'sh', 'zsh']);
  assert.equal(Shells[1].File, '/bin/bash');
});

test('without a password-database entry, $SHELL decides the default', () => {
  const Shells = ListShells(machine({ Env: { SHELL: '/bin/zsh' } }));
  assert.equal(Shells[0].File, '/bin/zsh');
});

test('shells that are not on the machine are not offered', () => {
  const Shells = ListShells(machine({ LoginShell: '/bin/zsh', ...having('/bin/sh') }));
  assert.deepEqual(
    Shells.map((Shell) => Shell.File),
    ['/bin/sh']
  );
  assert.deepEqual(ListShells(machine({ Exists: () => false })), []);
});

test('an account whose login shell lets nobody in falls back to a real shell', () => {
  for (const LoginShell of ['/usr/sbin/nologin', '/bin/false', 'relative/sh', '']) {
    // bash where there is one: it completes names, which plain sh may not.
    const Shells = ListShells(machine({ LoginShell }));
    assert.equal(Shells[0].File, '/bin/bash', LoginShell);
    assert.ok(!Shells.some((Shell) => Shell.ID === 'nologin' || Shell.ID === 'false'));
    assert.equal(ListShells(machine({ LoginShell, ...having('/bin/sh') }))[0].File, '/bin/sh');
  }
  assert.equal(
    ListShells(machine({ Platform: 'darwin', LoginShell: '/usr/bin/false' }))[0].ID,
    'zsh'
  );
});

test('/etc/shells is read as a list of paths, comments and blank lines aside', () => {
  assert.deepEqual(
    ParseRegisteredShells(
      [
        '# /etc/shells: valid login shells',
        '/bin/sh',
        '',
        '  /bin/bash   # the usual',
        '/usr/bin/fish\r',
        'zsh',
        '/bin/bash',
      ].join('\n')
    ),
    ['/bin/sh', '/bin/bash', '/usr/bin/fish']
  );
  assert.deepEqual(ParseRegisteredShells(''), []);
  assert.deepEqual(ParseRegisteredShells(undefined), []);
});

test('shells the system registers are offered, but not the entries that are no shell', () => {
  const Registered = [
    '/bin/sh',
    '/bin/bash',
    '/usr/bin/bash',
    '/bin/rbash',
    '/bin/rksh93',
    '/usr/bin/rzsh',
    '/usr/bin/tmux',
    '/usr/bin/screen',
    '/usr/sbin/nologin',
    '/usr/bin/git-shell',
    '/usr/bin/elvish',
    '/opt/odd name/sh2',
    '/usr/bin/we;rd',
  ];
  const Shells = ListShells(
    machine({ LoginShell: '/bin/bash', Registered, Exists: (File) => Registered.includes(File) })
  );
  assert.deepEqual(ids(Shells), ['bash', 'sh', 'elvish', 'sh2']);
  // A shell this app does not know is started bare: a flag it does not take
  // would stop it starting at all.
  assert.deepEqual(Shells.find((Shell) => Shell.ID === 'elvish').Args, []);
  assert.deepEqual(Shells.find((Shell) => Shell.ID === 'bash').Args, ['-l']);
});

test('ksh goes by its usual name whichever version the system registers', () => {
  const Shells = ListShells(
    machine({
      LoginShell: '/bin/bash',
      Registered: ['/bin/ksh93', '/usr/bin/ksh93'],
      ...having('/bin/bash', '/bin/ksh93', '/usr/bin/ksh93'),
    })
  );
  assert.deepEqual(
    Shells.map((Shell) => [Shell.ID, Shell.Label, Shell.Args]),
    [
      ['bash', 'bash', ['-l']],
      ['ksh93', 'ksh', ['-l']],
    ]
  );
});

test('shells nothing registers are still found where they are usually installed', () => {
  const Shells = ListShells(
    machine({
      Platform: 'darwin',
      LoginShell: '/bin/zsh',
      ...having(
        '/bin/zsh',
        '/bin/bash',
        '/opt/homebrew/bin/fish',
        '/usr/local/bin/pwsh',
        '/opt/homebrew/bin/nu'
      ),
    })
  );
  assert.deepEqual(
    Shells.map((Shell) => [Shell.ID, Shell.Label, Shell.File, Shell.Args]),
    [
      ['zsh', 'zsh', '/bin/zsh', ['-l']],
      ['bash', 'bash', '/bin/bash', ['-l']],
      ['fish', 'fish', '/opt/homebrew/bin/fish', ['-l']],
      ['pwsh', 'PowerShell', '/usr/local/bin/pwsh', ['-Login', '-NoLogo']],
      ['nu', 'Nushell', '/opt/homebrew/bin/nu', ['-l']],
    ]
  );
});

test('one program under two names is listed once', () => {
  // Debian and Ubuntu: sh is dash, and /bin is /usr/bin.
  const Real = {
    '/bin/bash': '/usr/bin/bash',
    '/bin/sh': '/usr/bin/dash',
    '/bin/dash': '/usr/bin/dash',
    '/usr/bin/dash': '/usr/bin/dash',
  };
  const Shells = ListShells(
    machine({
      LoginShell: '/bin/bash',
      Registered: ['/bin/sh', '/usr/bin/sh', '/bin/bash', '/usr/bin/bash', '/usr/bin/dash'],
      Exists: (File) => File in Real || File === '/usr/bin/bash',
      Resolve: (File) => Real[File] || File,
    })
  );
  assert.deepEqual(ids(Shells), ['bash', 'sh']);
  // A link that cannot be followed is taken as it stands.
  const Broken = ListShells(
    machine({
      LoginShell: '/bin/bash',
      ...having('/bin/bash', '/bin/sh'),
      Resolve: () => {
        throw new Error('ELOOP');
      },
    })
  );
  assert.deepEqual(ids(Broken), ['bash', 'sh']);
});

test('a machine with a great many shells offers no more than the server will list', () => {
  const Registered = Array.from({ length: 40 }, (_, Index) => `/opt/shells/shell${Index}`);
  const Shells = ListShells(machine({ LoginShell: '/bin/bash', Registered }));
  // A dozen, and the administrator's after them: it is never the one crowded out.
  assert.equal(Shells.length, 13);
  assert.equal(Shells[0].ID, 'bash');
  assert.equal(Shells.at(-1).ID, ELEVATED_SHELL_ID);
});

test('a machine with sudo offers a root shell, last and marked as administrator', () => {
  const Shells = ListShells(
    machine({ LoginShell: '/bin/bash', ...having('/bin/bash', '/bin/sh', '/usr/bin/sudo') })
  );
  assert.deepEqual(ids(Shells), ['bash', 'sh', 'administrator']);
  assert.deepEqual(Shells.at(-1), {
    ID: 'administrator',
    Label: 'Administrator (sudo)',
    File: '/usr/bin/sudo',
    // root's own login shell, as "sudo -i" typed at the machine would give.
    Args: ['-i'],
    Elevated: true,
  });
  // The ordinary shells are not marked at all.
  assert.ok(Shells.slice(0, -1).every((Shell) => !('Elevated' in Shell)));
  // A registered shell cannot take the administrator's name for itself.
  const Odd = ListShells(
    machine({
      LoginShell: '/bin/bash',
      Registered: ['/opt/administrator'],
      ...having('/bin/bash', '/opt/administrator', '/usr/bin/sudo'),
    })
  );
  assert.deepEqual(
    Odd.map((Shell) => [Shell.ID, Shell.File]),
    [
      ['bash', '/bin/bash'],
      ['administrator', '/usr/bin/sudo'],
    ]
  );
  // It is never what a request that names no shell gets.
  assert.equal(PickShell(Shells, undefined).ID, 'bash');
  assert.equal(PickShell(Shells, 'administrator').File, '/usr/bin/sudo');
});

test('doas stands in where there is no sudo, and neither means no root shell', () => {
  const Doas = ListShells(
    machine({ LoginShell: '/bin/sh', ...having('/bin/sh', '/usr/bin/doas') })
  );
  assert.deepEqual(
    [Doas.at(-1).Label, Doas.at(-1).File, Doas.at(-1).Args],
    ['Administrator (doas)', '/usr/bin/doas', ['-s']]
  );
  const Both = ListShells(
    machine({ LoginShell: '/bin/sh', ...having('/bin/sh', '/usr/bin/doas', '/usr/local/bin/sudo') })
  );
  assert.equal(Both.filter((Shell) => Shell.Elevated).length, 1);
  assert.equal(Both.at(-1).File, '/usr/local/bin/sudo');
  const Neither = ListShells(machine({ LoginShell: '/bin/sh', ...having('/bin/sh') }));
  assert.deepEqual(ids(Neither), ['sh']);
  // Nothing to start at all: sudo alone is not offered.
  assert.deepEqual(ListShells(machine({ ...having('/usr/bin/sudo') })), []);
});

test('an app already running as root says so of every shell, and offers no sudo', () => {
  const Shells = ListShells(
    machine({
      LoginShell: '/bin/bash',
      Elevated: true,
      ...having('/bin/bash', '/bin/sh', '/usr/bin/sudo'),
    })
  );
  assert.deepEqual(
    Shells.map((Shell) => [Shell.ID, Shell.Elevated]),
    [
      ['bash', true],
      ['sh', true],
    ]
  );
});

test('Windows offers an administrator shell only through its own sudo, set to run inline', () => {
  const Env = { SystemRoot: 'C:\\Windows' };
  const Sudo = 'C:\\Windows\\System32\\sudo.exe';
  const PowerShell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const windows = (overrides) =>
    ListShells(machine({ Platform: 'win32', Env, ...having(Sudo, PowerShell), ...overrides }));

  // sudo.exe is there on Windows 11 whether or not it is switched on.
  assert.deepEqual(ids(windows({})), ['powershell', 'cmd']);
  assert.deepEqual(ids(windows({ SudoInline: false })), ['powershell', 'cmd']);

  const Shells = windows({ SudoInline: true });
  assert.deepEqual(ids(Shells), ['powershell', 'cmd', 'administrator']);
  assert.deepEqual(Shells.at(-1), {
    ID: 'administrator',
    Label: 'Administrator (Windows sudo)',
    File: Sudo,
    // No flag of sudo's own: it runs the way the machine has it set, inline.
    Args: [PowerShell, '-NoLogo'],
    Elevated: true,
  });
  // Said to be on, on a Windows that has no sudo.exe.
  assert.deepEqual(ids(windows({ SudoInline: true, ...having(PowerShell) })), [
    'powershell',
    'cmd',
  ]);
});

test('a Windows app running as administrator says so of every shell', () => {
  const Shells = ListShells(
    machine({
      Platform: 'win32',
      Env: { SystemRoot: 'C:\\Windows' },
      Elevated: true,
      SudoInline: true,
      Exists: (File) => /sudo\.exe$|powershell\.exe$/.test(File),
    })
  );
  assert.deepEqual(
    Shells.map((Shell) => [Shell.ID, Shell.Elevated]),
    [
      ['powershell', true],
      ['cmd', true],
    ]
  );
});

// --- With the administrator helper installed (Modules/Elevation) ----------------

test('with the helper installed, the root shell comes from it and sudo is not offered', () => {
  const Shells = ListShells(
    machine({
      LoginShell: '/bin/bash',
      Helper: true,
      ...having('/bin/bash', '/bin/sh', '/usr/bin/sudo'),
    })
  );
  assert.deepEqual(ids(Shells), ['bash', 'sh', 'administrator']);
  assert.deepEqual(Shells.at(-1), {
    ID: 'administrator',
    Label: 'Administrator',
    // No program of its own: root's own login shell, whatever that is, which
    // only the helper (running as root) can know.
    File: '',
    Args: [],
    Elevated: true,
    Helper: 'login',
  });
  assert.ok(Shells.slice(0, -1).every((Shell) => !('Helper' in Shell)));
  // The helper needs no sudo on the path of whoever is logged in to list it.
  const Bare = ListShells(machine({ LoginShell: '/bin/sh', Helper: true, ...having('/bin/sh') }));
  assert.deepEqual(ids(Bare), ['sh', 'administrator']);
  // It is still never what a request that names no shell gets.
  assert.equal(PickShell(Shells, undefined).ID, 'bash');
  assert.equal(PickShell(Shells, 'administrator').Helper, 'login');
  // And an app that already runs as root has no use for it.
  const Root = ListShells(
    machine({ LoginShell: '/bin/bash', Helper: true, Elevated: true, ...having('/bin/bash') })
  );
  assert.deepEqual(ids(Root), ['bash']);
});

test('with the helper installed, Windows offers PowerShell and the Command Prompt as administrator', () => {
  const Env = { SystemRoot: 'C:\\Windows' };
  const Sudo = 'C:\\Windows\\System32\\sudo.exe';
  const PowerShell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const Cmd = 'C:\\Windows\\System32\\cmd.exe';
  const windows = (overrides) =>
    ListShells(machine({ Platform: 'win32', Env, ...having(Sudo, PowerShell), ...overrides }));

  const Shells = windows({ Helper: true });
  assert.deepEqual(ids(Shells), ['powershell', 'cmd', 'administrator', 'administrator-cmd']);
  assert.deepEqual(Shells.slice(-2), [
    {
      ID: 'administrator',
      Label: 'PowerShell (administrator)',
      File: PowerShell,
      Args: ['-NoLogo'],
      Elevated: true,
      Helper: 'program',
    },
    {
      ID: 'administrator-cmd',
      Label: 'Command Prompt (administrator)',
      File: Cmd,
      Args: [],
      Elevated: true,
      Helper: 'program',
    },
  ]);
  // In place of Windows' own sudo, which may still ask at the machine's screen.
  const Both = windows({ Helper: true, SudoInline: true });
  assert.deepEqual(ids(Both), ['powershell', 'cmd', 'administrator', 'administrator-cmd']);
  assert.ok(Both.every((Shell) => Shell.File !== Sudo));
  // An app already running as administrator: every shell is one already.
  assert.deepEqual(ids(windows({ Helper: true, Elevated: true })), ['powershell', 'cmd']);
  // The arguments are the shell's own list, not one shared with it.
  assert.notEqual(Shells[2].Args, Shells[0].Args);
});

test('how a shell is started by the helper stays on this machine', () => {
  const Shells = ListShells(
    machine({ LoginShell: '/bin/bash', Helper: true, ...having('/bin/bash') })
  );
  assert.deepEqual(Shells.map(DescribeShell), [
    { ID: 'bash', Label: 'bash' },
    { ID: 'administrator', Label: 'Administrator', Elevated: true },
  ]);
});

test('a shell is started as a login shell the way that shell wants it', () => {
  assert.deepEqual(LoginArgsFor('/bin/zsh'), ['-l']);
  assert.deepEqual(LoginArgsFor('/usr/local/bin/bash'), ['-l']);
  // One not known here is started as it is.
  assert.deepEqual(LoginArgsFor('/opt/odd/shell'), []);
  // A list of its own each time: nothing a caller does to it lasts.
  LoginArgsFor('/bin/zsh').push('-x');
  assert.deepEqual(LoginArgsFor('/bin/zsh'), ['-l']);
});

test('the server is told what a shell is called and whether it is an administrator one, no more', () => {
  const Shells = ListShells(
    machine({ LoginShell: '/bin/bash', ...having('/bin/bash', '/usr/bin/sudo') })
  );
  assert.deepEqual(Shells.map(DescribeShell), [
    { ID: 'bash', Label: 'bash' },
    { ID: 'administrator', Label: 'Administrator (sudo)', Elevated: true },
  ]);
});

test('Windows offers PowerShell first and the Command Prompt, from the system folder', () => {
  const Shells = ListShells(
    machine({
      Platform: 'win32',
      Env: { SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      Exists: (File) => /\\WindowsPowerShell\\/.test(File),
    })
  );
  assert.deepEqual(
    Shells.map((Shell) => [Shell.ID, Shell.Label, Shell.File]),
    [
      [
        'powershell',
        'PowerShell',
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ],
      ['cmd', 'Command Prompt', 'C:\\Windows\\System32\\cmd.exe'],
    ]
  );
});

test('Windows adds PowerShell 7 when it is installed, and survives a bare environment', () => {
  const WithSeven = ListShells(
    machine({
      Platform: 'win32',
      Env: { ProgramFiles: 'D:\\Programs' },
      Exists: (File) => !/Git|wsl/.test(File),
    })
  );
  assert.deepEqual(ids(WithSeven), ['powershell', 'pwsh', 'cmd']);
  assert.equal(WithSeven[1].File, 'D:\\Programs\\PowerShell\\7\\pwsh.exe');

  // Installed from the Store: only a launcher, in the user's own apps folder.
  const Store = 'C:\\Users\\op\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe';
  const FromStore = ListShells(
    machine({
      Platform: 'win32',
      Env: { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\op\\AppData\\Local' },
      ...having(Store),
    })
  );
  assert.equal(FromStore.find((Shell) => Shell.ID === 'pwsh').File, Store);

  // Nothing found on disk: the bare names still resolve from PATH.
  const Bare = ListShells(machine({ Platform: 'win32', Exists: () => false }));
  assert.deepEqual(
    Bare.map((Shell) => Shell.File),
    ['powershell.exe', 'C:\\Windows\\System32\\cmd.exe']
  );
});

test('Windows adds Git Bash where Git for Windows is installed, for everyone or one user', () => {
  const Env = {
    SystemRoot: 'C:\\Windows',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\op\\AppData\\Local',
  };
  for (const File of [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    'C:\\Users\\op\\AppData\\Local\\Programs\\Git\\bin\\bash.exe',
  ]) {
    const Shells = ListShells(machine({ Platform: 'win32', Env, ...having(File) }));
    assert.deepEqual(ids(Shells), ['powershell', 'cmd', 'git-bash'], File);
    assert.deepEqual(
      Shells.at(-1),
      { ID: 'git-bash', Label: 'Git Bash', File, Args: ['--login', '-i'] },
      File
    );
  }
});

test('Windows offers WSL only once a Linux is installed under it', () => {
  const Env = { SystemRoot: 'C:\\Windows' };
  const Wsl = 'C:\\Windows\\System32\\wsl.exe';
  // wsl.exe is on every recent Windows, with or without anything to run.
  assert.deepEqual(ids(ListShells(machine({ Platform: 'win32', Env, ...having(Wsl) }))), [
    'powershell',
    'cmd',
  ]);
  assert.deepEqual(
    ids(ListShells(machine({ Platform: 'win32', Env, Wsl: false, ...having(Wsl) }))),
    ['powershell', 'cmd']
  );
  const Shells = ListShells(machine({ Platform: 'win32', Env, Wsl: true, ...having(Wsl) }));
  assert.deepEqual(Shells.at(-1), { ID: 'wsl', Label: 'WSL', File: Wsl, Args: ['~'] });
  // Said to be installed, and no wsl.exe to start it with.
  assert.deepEqual(
    ids(ListShells(machine({ Platform: 'win32', Env, Wsl: true, Exists: () => false }))),
    ['powershell', 'cmd']
  );
});

test('every shell a machine offers has a name the server will accept', () => {
  const Everything = [
    machine({ Platform: 'win32', Wsl: true }),
    machine({ Platform: 'darwin', LoginShell: '/bin/zsh' }),
    machine({ LoginShell: '/bin/bash', Registered: ['/usr/bin/fish', '/usr/bin/xonsh'] }),
  ];
  for (const Machine of Everything) {
    const Shells = ListShells(Machine);
    assert.ok(Shells.length > 1 && Shells.length <= 16);
    assert.equal(new Set(ids(Shells)).size, Shells.length);
    for (const Shell of Shells) {
      assert.match(Shell.ID, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
      assert.ok(Shell.Label.length > 0 && Shell.Label.length <= 64);
    }
  }
});

test('a request picks the shell it names, the default when it names none, and nothing unknown', () => {
  const Shells = ListShells(machine({ Platform: 'darwin', LoginShell: '/bin/zsh' }));
  assert.equal(PickShell(Shells, undefined).ID, 'zsh');
  assert.equal(PickShell(Shells, null).ID, 'zsh');
  assert.equal(PickShell(Shells, '').ID, 'zsh');
  assert.equal(PickShell(Shells, 'bash').ID, 'bash');
  assert.equal(PickShell(Shells, '/bin/bash'), null);
  assert.equal(PickShell(Shells, 'powershell'), null);
  assert.equal(PickShell(Shells, { ID: 'bash' }), null);
  assert.equal(PickShell([], undefined), null);
});

test('a shell starts with the user environment, a terminal type and a locale', () => {
  const Env = ShellEnvironmentFor('darwin', {
    PATH: '/usr/bin',
    HOME: '/Users/op',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--inspect',
    EMPTY: undefined,
  });
  assert.deepEqual(Env, {
    PATH: '/usr/bin',
    HOME: '/Users/op',
    TERM_PROGRAM: 'ShowTrak',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
  });
  assert.equal(ShellEnvironmentFor('linux', {}).LANG, 'C.UTF-8');
  // A locale that is already set is the user's choice.
  assert.equal(ShellEnvironmentFor('linux', { LANG: 'de_DE.UTF-8' }).LANG, 'de_DE.UTF-8');
  assert.equal(ShellEnvironmentFor('linux', { LC_ALL: 'C' }).LANG, undefined);
});

test('the shell is told which terminal it is in, not the one this app was started from', () => {
  // Started by a developer from VS Code's terminal inside tmux, over ssh: a
  // shell that inherits these loads the wrong integrations and shows the
  // wrong prompt.
  const Env = ShellEnvironmentFor(
    'linux',
    {
      PATH: '/usr/bin',
      HOME: '/home/op',
      TERM: 'screen',
      TERM_PROGRAM: 'vscode',
      TERM_PROGRAM_VERSION: '1.99.0',
      TERM_SESSION_ID: 'abc',
      TERMINFO: '/opt/kitty/terminfo',
      VSCODE_INJECTION: '1',
      VSCODE_GIT_ASKPASS_NODE: '/x',
      ITERM_SESSION_ID: 'w0t0p0',
      KITTY_WINDOW_ID: '1',
      TMUX: '/tmp/tmux-1000/default,1,0',
      TMUX_PANE: '%1',
      STY: '1.pts-0',
      WINDOWID: '4194311',
      COLORFGBG: '15;0',
      SSH_TTY: '/dev/pts/3',
      SSH_CLIENT: '10.0.0.9 1 22',
      SSH_CONNECTION: '10.0.0.9 1 10.0.0.1 22',
      SSH_AUTH_SOCK: '/run/user/1000/agent',
      SHLVL: '3',
      OLDPWD: '/somewhere',
      PWD: '/opt/app',
      _: '/usr/bin/node',
    },
    { Version: '3.32.0' }
  );
  assert.deepEqual(Env, {
    PATH: '/usr/bin',
    HOME: '/home/op',
    // An ssh agent is the user's, and still useful.
    SSH_AUTH_SOCK: '/run/user/1000/agent',
    TERM_PROGRAM: 'ShowTrak',
    TERM_PROGRAM_VERSION: '3.32.0',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'C.UTF-8',
  });
});

test('what Electron, Node and npm were started with is left out, and the desktop is the real one', () => {
  const Env = ShellEnvironmentFor('linux', {
    PATH: '/usr/bin',
    HOME: '/home/op',
    LANG: 'en_GB.UTF-8',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--max-old-space-size=4096',
    NODE_ENV: 'production',
    npm_config_cache: '/home/op/.npm',
    npm_lifecycle_event: 'start',
    INIT_CWD: '/src',
    CHROME_DESKTOP: 'showtrak-client.desktop',
    XDG_CURRENT_DESKTOP: 'Unity',
    ORIGINAL_XDG_CURRENT_DESKTOP: 'ubuntu:GNOME',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DISPLAY: ':0',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  });
  assert.deepEqual(Env, {
    PATH: '/usr/bin',
    HOME: '/home/op',
    LANG: 'en_GB.UTF-8',
    // Programs started from the shell (xdg-open, a browser) need the session.
    XDG_CURRENT_DESKTOP: 'ubuntu:GNOME',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DISPLAY: ':0',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    TERM_PROGRAM: 'ShowTrak',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  });
  // Electron writes the literal word when there was no desktop to remember.
  assert.equal(
    ShellEnvironmentFor('linux', { ORIGINAL_XDG_CURRENT_DESKTOP: 'undefined' }).XDG_CURRENT_DESKTOP,
    undefined
  );
});

test('started with next to nothing set, the shell still gets what a login would have given it', () => {
  // A service manager: no HOME, no USER. Without them a shell cannot find its
  // own start-up files, so there is no history and no completion set-up.
  const Account = { Home: '/home/op', User: 'op', Shell: '/bin/bash' };
  const Bare = ShellEnvironmentFor('linux', { PATH: '/usr/bin' }, Account);
  assert.equal(Bare.HOME, '/home/op');
  assert.equal(Bare.USER, 'op');
  assert.equal(Bare.LOGNAME, 'op');
  assert.equal(Bare.SHELL, '/bin/bash');

  // What is set is left alone: it is how this app was told to run.
  const Set = ShellEnvironmentFor(
    'linux',
    { HOME: '/srv/kiosk', USER: 'kiosk', LOGNAME: 'kiosk', SHELL: '/bin/zsh' },
    Account
  );
  assert.deepEqual(
    [Set.HOME, Set.USER, Set.LOGNAME, Set.SHELL],
    ['/srv/kiosk', 'kiosk', 'kiosk', '/bin/zsh']
  );
  // Nothing known about the account: nothing made up.
  const Unknown = ShellEnvironmentFor('linux', {}, {});
  assert.equal('HOME' in Unknown, false);
  assert.equal('USER' in Unknown, false);
  assert.equal('LOGNAME' in Unknown, false);
});

test('Windows shells get the environment as it is, minus what Electron was started with', () => {
  assert.deepEqual(
    ShellEnvironmentFor(
      'win32',
      {
        Path: 'C:\\Windows',
        USERPROFILE: 'C:\\Users\\op',
        ELECTRON_NO_ASAR: '1',
        npm_config_cache: 'C:\\npm',
        WT_SESSION: 'guid',
      },
      { Home: 'C:\\Users\\op', User: 'op' }
    ),
    {
      Path: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\op',
      TERM_PROGRAM: 'ShowTrak',
    }
  );
});
