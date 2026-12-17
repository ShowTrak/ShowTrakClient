const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/Modules/Elevation/helper-core.ts: shells on a pseudo-terminal (which
// shell, where, at what size, with what environment, and what they print), and
// the input, size and flow the client sends them. Processes and pseudo-terminals
// are recording fakes (test/helpers/elevation-helper-core-harness.js): nothing
// is started, as root or at all.

const { kinds, load, pipe, pty } = require('./helpers/elevation-helper-core-harness');

// --- Shells on a pseudo-terminal --------------------------------------------------

test('a terminal with no program named is a login shell of the account the helper runs as', () => {
  const { Helper, Sent, Ptys } = load();
  Helper.Handle(pty({ ID: 9 }));
  assert.equal(Ptys.length, 1);
  const Pty = Ptys[0];
  assert.equal(Pty.File, '/bin/bash');
  assert.deepEqual(Pty.Args, ['--login-for=/bin/bash']);
  assert.equal(Pty.Options.name, 'xterm-256color');
  assert.equal(Pty.Options.cols, 120);
  assert.equal(Pty.Options.rows, 40);
  assert.equal(Pty.Options.cwd, '/root');
  // Said at once: a terminal is running as soon as there is one.
  assert.deepEqual(Sent, [{ T: 'started', ID: 9, Pid: Pty.pid }]);
});

test('an empty name is no name: still the login shell, started its own way', () => {
  const { Helper, Ptys } = load();
  Helper.Handle(pty({ File: '', Args: ['-c', 'id'] }));
  assert.equal(Ptys[0].File, '/bin/bash');
  // The client's arguments were for a program it did not name.
  assert.deepEqual(Ptys[0].Args, ['--login-for=/bin/bash']);
});

test('a name that is not text is no name either', () => {
  // Only reachable with a message no client of ours sends: the account's own
  // shell must not be started with arguments and an environment that came
  // along for something else.
  for (const File of [42, true, {}, ['sh']]) {
    const { Helper, Ptys } = load();
    Helper.Handle(pty({ File, Args: ['-c', 'id'], Env: { SECRET: 'x', TERM: 'xterm' } }));
    assert.equal(Ptys[0].File, '/bin/bash', JSON.stringify(File));
    assert.deepEqual(Ptys[0].Args, ['--login-for=/bin/bash'], JSON.stringify(File));
    assert.equal(Ptys[0].Options.env.SECRET, undefined, JSON.stringify(File));
    assert.equal(Ptys[0].Options.env.TERM, 'xterm', JSON.stringify(File));
  }
});

test('an account with no shell of its own gets sh, and on Windows an error', () => {
  for (const Platform of ['linux', 'darwin']) {
    const { Helper, Ptys } = load({
      Platform,
      Identity: { Home: '/root', User: 'root', Shell: null },
    });
    Helper.Handle(pty());
    assert.equal(Ptys[0].File, '/bin/sh', Platform);
    assert.deepEqual(Ptys[0].Args, ['--login-for=/bin/sh'], Platform);
  }
  const { Helper, Sent, Ptys } = load({
    Platform: 'win32',
    Identity: { Home: 'C:\\Users\\op', User: 'op', Shell: null },
  });
  Helper.Handle(pty({ ID: 4 }));
  assert.equal(Ptys.length, 0);
  assert.deepEqual(kinds(Sent), ['error']);
  assert.equal(Sent[0].ID, 4);
  assert.match(Sent[0].Message, /No shell/);
  assert.equal(Helper.IsIdle(), true);
});

test("the account's own login shell starts from a clean environment, as sudo -i gives one", () => {
  const { Helper, Ptys } = load({
    Env: {
      PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
      TZ: 'Europe/London',
      SUDO_USER: 'op',
      SUDO_UID: '1000',
      SUDO_GID: '1000',
      // The helper's own, and no business of a shell's.
      APPDATA: '/root/.local/share/ShowTrakClientHelper',
      ELECTRON_RUN_AS_NODE: '1',
    },
  });
  Helper.Handle(
    pty({
      Env: {
        // What describes the terminal at the far end.
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        TERM_PROGRAM: 'ShowTrak',
        TERM_PROGRAM_VERSION: '3.32.0',
        LANG: 'en_GB.UTF-8',
        // What belongs to whoever uses the client.
        PATH: '/home/op/bin:/usr/bin',
        HOME: '/home/op',
        USER: 'op',
        LOGNAME: 'op',
        SHELL: '/usr/bin/fish',
        XDG_RUNTIME_DIR: '/run/user/1000',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        SSH_AUTH_SOCK: '/run/user/1000/agent',
        DISPLAY: ':0',
        LD_PRELOAD: '/home/op/evil.so',
        SHOW: 'Hamlet',
      },
    })
  );
  assert.deepEqual(Ptys[0].Options.env, {
    PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
    TZ: 'Europe/London',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'ShowTrak',
    TERM_PROGRAM_VERSION: '3.32.0',
    LANG: 'en_GB.UTF-8',
    SHOWTRAK_ELEVATED: '1',
    HOME: '/root',
    USER: 'root',
    LOGNAME: 'root',
    SUDO_USER: 'op',
    SUDO_UID: '1000',
    SUDO_GID: '1000',
    SHELL: '/bin/bash',
  });
});

test("the helper's own locale comes before the client's, and the client's fills the gaps", () => {
  const { Helper, Ptys } = load({ Env: { LANG: 'C.UTF-8', LC_CTYPE: '' } });
  Helper.Handle(
    pty({ Env: { LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', LC_CTYPE: 'UTF-8', TZ: 'Mars/Base' } })
  );
  const { env } = Ptys[0].Options;
  assert.equal(env.LANG, 'C.UTF-8');
  assert.equal(env.LC_ALL, 'de_DE.UTF-8');
  assert.equal(env.LC_CTYPE, 'UTF-8');
  // Where the machine is, is the machine's to say.
  assert.equal('TZ' in env, false);
  // With no PATH of its own to give, the helper does not borrow the client's.
  assert.equal('PATH' in env, false);
});

test('a terminal for a named program keeps the environment the client asked for', () => {
  const { Helper, Ptys } = load({ Env: { PATH: '/usr/sbin:/usr/bin', SUDO_USER: 'op' } });
  Helper.Handle(
    pty({
      File: '/usr/bin/zsh',
      Args: ['-l'],
      Cwd: '/srv/show',
      Env: { PATH: '/home/op/bin:/usr/bin', HOME: '/home/op', USER: 'op', SHOW: 'Hamlet' },
    })
  );
  const Pty = Ptys[0];
  assert.equal(Pty.File, '/usr/bin/zsh');
  assert.deepEqual(Pty.Args, ['-l'], 'started with what the client said, not as a login shell');
  assert.equal(Pty.Options.cwd, '/srv/show');
  assert.deepEqual(Pty.Options.env, {
    PATH: '/home/op/bin:/usr/bin',
    SHOW: 'Hamlet',
    SHOWTRAK_ELEVATED: '1',
    // Still the account that runs it, and still who asked.
    HOME: '/root',
    USER: 'root',
    LOGNAME: 'root',
    SUDO_USER: 'op',
    SHELL: '/usr/bin/zsh',
  });
});

test('SHELL names the shell that was started, on macOS and Linux only', () => {
  for (const Platform of ['linux', 'darwin']) {
    const { Helper, Ptys } = load({ Platform });
    Helper.Handle(pty({ ID: 1, Env: { SHELL: '/usr/bin/fish' } }));
    Helper.Handle(pty({ ID: 2, File: '/bin/zsh', Env: { SHELL: '/usr/bin/fish' } }));
    assert.equal(Ptys[0].Options.env.SHELL, '/bin/bash', Platform);
    assert.equal(Ptys[1].Options.env.SHELL, '/bin/zsh', Platform);
  }
  const Windows = load({
    Platform: 'win32',
    Identity: { Home: 'C:\\Users\\op', User: 'op', Shell: 'C:\\Windows\\System32\\cmd.exe' },
  });
  Windows.Helper.Handle(pty({ ID: 1, Env: { Path: 'C:\\Windows' } }));
  Windows.Helper.Handle(pty({ ID: 2, File: 'powershell.exe', Env: { Path: 'C:\\Windows' } }));
  for (const Pty of Windows.Ptys) {
    assert.deepEqual(Pty.Options.env, { Path: 'C:\\Windows', SHOWTRAK_ELEVATED: '1' });
  }
  assert.equal(Windows.Ptys[0].File, 'C:\\Windows\\System32\\cmd.exe');
});

test('a terminal starts where it is told, else at home, at the size asked or the usual one', () => {
  const { Helper, Ptys } = load();
  Helper.Handle(pty({ ID: 1, Cwd: '/srv/show', Cols: 132, Rows: 43 }));
  Helper.Handle(pty({ ID: 2, Cwd: null, Cols: undefined, Rows: undefined }));
  Helper.Handle(pty({ ID: 3, Cwd: '', Cols: '132', Rows: 43.5 }));
  assert.deepEqual(
    Ptys.map((Pty) => [Pty.Options.cwd, Pty.Options.cols, Pty.Options.rows]),
    [
      ['/srv/show', 132, 43],
      ['/root', 80, 24],
      ['/root', 80, 24],
    ]
  );
  // No home known: wherever the helper itself is.
  const Homeless = load({ Identity: { Home: null, User: 'root', Shell: '/bin/sh' } });
  Homeless.Helper.Handle(pty());
  assert.equal(Homeless.Ptys[0].Options.cwd, process.cwd());
});

test('what a terminal prints is passed back as text, and its end is reported once', () => {
  const { Helper, Sent, Ptys } = load();
  Helper.Handle(pty({ ID: 5 }));
  Sent.length = 0;
  Ptys[0].data('root@stage:~# ');
  Ptys[0].data('');
  Ptys[0].data(Buffer.from('not text'));
  assert.deepEqual(Sent, [{ T: 'data', ID: 5, S: 't', D: 'root@stage:~# ' }]);

  Ptys[0].exit({ exitCode: 0, signal: 0 });
  // A terminal has no pipes to drain: its exit is the whole of its end.
  assert.deepEqual(Sent.at(-1), { T: 'exit', ID: 5, Code: 0, Signal: null });
  assert.equal(Sent.length, 2);
  assert.equal(Helper.IsIdle(), true);
});

test('a terminal ended by a signal says which, and one with no code says so', () => {
  const { Helper, Sent, Ptys } = load();
  Helper.Handle(pty({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Ptys[0].exit({ exitCode: 0, signal: 1 });
  assert.deepEqual(Sent.at(-1), { T: 'exit', ID: 1, Code: 0, Signal: 1 });
  Ptys[1].exit({ exitCode: undefined });
  assert.deepEqual(Sent.at(-1), { T: 'exit', ID: 2, Code: null, Signal: null });
});

test('a machine with no pseudo-terminal to give is answered with why', () => {
  const { Helper, Sent } = load({
    SpawnPty() {
      throw new Error('node-pty has no build for linux-riscv64');
    },
  });
  Helper.Handle(pty({ ID: 6 }));
  assert.deepEqual(Sent, [
    { T: 'error', ID: 6, Message: 'node-pty has no build for linux-riscv64' },
  ]);
  assert.equal(Helper.IsIdle(), true);
});

// --- Input, size, flow --------------------------------------------------------

test('input, size and flow reach the terminal they name', () => {
  const { Helper, Ptys } = load();
  Helper.Handle(pty({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Helper.Handle({ T: 'input', ID: 2, Data: 'whoami\r' });
  Helper.Handle({ T: 'resize', ID: 2, Cols: 132, Rows: 43 });
  Helper.Handle({ T: 'pause', ID: 2 });
  Helper.Handle({ T: 'resume', ID: 2 });
  assert.deepEqual(Ptys[1].written, ['whoami\r']);
  assert.deepEqual(Ptys[1].resized, [[132, 43]]);
  assert.deepEqual(Ptys[1].flow, ['pause', 'resume']);
  // And no other.
  assert.deepEqual([Ptys[0].written, Ptys[0].resized, Ptys[0].flow], [[], [], []]);
});

test('input that is not text and sizes that are not whole numbers are dropped', () => {
  const { Helper, Ptys } = load();
  Helper.Handle(pty());
  for (const Data of [undefined, null, 42, ['ls'], { toString: () => 'ls' }]) {
    Helper.Handle({ T: 'input', ID: 1, Data });
  }
  for (const [Cols, Rows] of [
    [undefined, undefined],
    [80, undefined],
    ['80', '24'],
    [80.5, 24],
    [80, NaN],
    [Infinity, 24],
  ]) {
    Helper.Handle({ T: 'resize', ID: 1, Cols, Rows });
  }
  assert.deepEqual(Ptys[0].written, []);
  assert.deepEqual(Ptys[0].resized, []);
});

test('a program with its output piped takes no input, size or flow', () => {
  const { Helper, Sent, Children } = load();
  Helper.Handle(pipe());
  Helper.Handle({ T: 'input', ID: 1, Data: 'y\n' });
  Helper.Handle({ T: 'resize', ID: 1, Cols: 132, Rows: 43 });
  Helper.Handle({ T: 'pause', ID: 1 });
  Helper.Handle({ T: 'resume', ID: 1 });
  assert.deepEqual(Children[0].stdin.written, []);
  assert.deepEqual(Children[0].killed, []);
  assert.deepEqual(Sent, []);
});

test('messages for something that is not running are passed over', () => {
  const { Helper, Sent, Ptys } = load();
  Helper.Handle(pty({ ID: 1 }));
  Ptys[0].exit({ exitCode: 0 });
  Sent.length = 0;
  for (const ID of [1, 2, '1', null, undefined]) {
    Helper.Handle({ T: 'input', ID, Data: 'ls\r' });
    Helper.Handle({ T: 'resize', ID, Cols: 80, Rows: 24 });
    Helper.Handle({ T: 'pause', ID });
    Helper.Handle({ T: 'resume', ID });
    Helper.Handle({ T: 'kill', ID, Signal: 'SIGKILL' });
  }
  assert.deepEqual(
    [Ptys[0].written, Ptys[0].resized, Ptys[0].flow, Ptys[0].killed],
    [[], [], [], []]
  );
  assert.deepEqual(Sent, []);
});

test('a terminal that has already gone does not bring the helper down', () => {
  const Gone = () => {
    throw new Error('ioctl(2) failed, EBADF');
  };
  const { Helper, Ptys } = load();
  Helper.Handle(pty());
  Object.assign(Ptys[0], { write: Gone, resize: Gone, pause: Gone, resume: Gone, kill: Gone });
  assert.doesNotThrow(() => {
    Helper.Handle({ T: 'input', ID: 1, Data: 'ls\r' });
    Helper.Handle({ T: 'resize', ID: 1, Cols: 80, Rows: 24 });
    Helper.Handle({ T: 'pause', ID: 1 });
    Helper.Handle({ T: 'resume', ID: 1 });
    Helper.Handle({ T: 'kill', ID: 1 });
    Helper.Disconnect();
  });
});
