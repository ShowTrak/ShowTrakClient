const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// Covers src/Modules/Elevation/helper-core.ts: what the administrator helper
// does with what the client asks of it - start a program with its output piped
// back, start a shell on a pseudo-terminal, pass input on, stop things - and
// what it leaves running when the client goes away. Processes and
// pseudo-terminals are recording fakes: nothing is started, as root or at all.

const { CreateHelper } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'helper-core.js')
);

// How long a shell gets to go after its terminal has, before it is killed.
const GRACE_MS = 3000;

function createFakeChild(Pid) {
  const Child = new EventEmitter();
  Child.pid = Pid;
  Child.stdout = new EventEmitter();
  Child.stderr = new EventEmitter();
  // Held back and let go again, as a real stream is: recorded.
  for (const Stream of [Child.stdout, Child.stderr]) {
    Stream.flow = [];
    Stream.pause = () => Stream.flow.push('pause');
    Stream.resume = () => Stream.flow.push('resume');
  }
  Child.killed = [];
  Child.kill = (Signal) => Child.killed.push(Signal);
  // There for the taking, so that leaving it alone is a choice.
  Child.stdin = { written: [], write: (Data) => Child.stdin.written.push(Data) };
  return Child;
}

function createFakePty(Pid) {
  const Pty = {
    pid: Pid,
    written: [],
    resized: [],
    killed: [],
    flow: [],
    onData: (Listener) => (Pty.data = Listener),
    onExit: (Listener) => (Pty.exit = Listener),
    write: (Data) => Pty.written.push(Data),
    resize: (Cols, Rows) => Pty.resized.push([Cols, Rows]),
    pause: () => Pty.flow.push('pause'),
    resume: () => Pty.flow.push('resume'),
    kill: (Signal) => Pty.killed.push(Signal),
  };
  return Pty;
}

// A helper running as root on Linux unless told otherwise, with everything it
// would touch recorded: Children and Ptys in the order they were started.
function load(overrides = {}) {
  const Sent = [];
  const Logged = [];
  const Children = [];
  const Ptys = [];
  const Helper = CreateHelper({
    Platform: 'linux',
    Env: {},
    Identity: { Home: '/root', User: 'root', Shell: '/bin/bash' },
    Spawn(File, Args, Options) {
      const Child = createFakeChild(4000 + Children.length);
      Object.assign(Child, { File, Args, Options });
      Children.push(Child);
      return Child;
    },
    SpawnPty(File, Args, Options) {
      const Pty = createFakePty(5000 + Ptys.length);
      Object.assign(Pty, { File, Args, Options });
      Ptys.push(Pty);
      return Pty;
    },
    LoginArgs: (File) => [`--login-for=${File}`],
    Send: (Message) => Sent.push(Message),
    Log: (Message) => Logged.push(Message),
    ...overrides,
  });
  return { Helper, Sent, Logged, Children, Ptys };
}

const pipe = (overrides) => ({
  T: 'spawn',
  ID: 1,
  Kind: 'pipe',
  File: '/usr/local/bin/start-show.sh',
  Args: ['--now'],
  Cwd: '/srv/show',
  Env: {},
  ...overrides,
});
const pty = (overrides) => ({
  T: 'spawn',
  ID: 1,
  Kind: 'pty',
  File: null,
  Args: [],
  Cwd: null,
  Env: {},
  Cols: 120,
  Rows: 40,
  ...overrides,
});
const kinds = (Sent) => Sent.map((Message) => Message.T);

// --- Programs with their output piped back ----------------------------------

test('a program is started as asked, and every step of its life is reported', () => {
  const { Helper, Sent, Children } = load();
  Helper.Handle(pipe({ ID: 7, Env: { SHOW: 'Hamlet' } }));
  assert.equal(Children.length, 1);
  const Child = Children[0];
  assert.equal(Child.File, '/usr/local/bin/start-show.sh');
  assert.deepEqual(Child.Args, ['--now']);
  assert.equal(Child.Options.cwd, '/srv/show');
  assert.equal(Child.Options.env.SHOW, 'Hamlet');
  assert.equal(Child.Options.windowsHide, true);
  // Nothing is said until the system says it started.
  assert.deepEqual(Sent, []);

  Child.emit('spawn');
  assert.deepEqual(Sent.at(-1), { T: 'started', ID: 7, Pid: Child.pid });

  Child.stdout.emit('data', Buffer.from('lights up\n'));
  assert.deepEqual(Sent.at(-1), {
    T: 'data',
    ID: 7,
    S: 'o',
    D: Buffer.from('lights up\n').toString('base64'),
  });
  Child.stderr.emit('data', Buffer.from('warning: haze low\n'));
  assert.deepEqual(Sent.at(-1), {
    T: 'data',
    ID: 7,
    S: 'e',
    D: Buffer.from('warning: haze low\n').toString('base64'),
  });

  Child.emit('exit', 0, null);
  assert.deepEqual(Sent.at(-1), { T: 'exit', ID: 7, Code: 0, Signal: null });
  Child.emit('close', 0, null);
  assert.deepEqual(Sent.at(-1), { T: 'close', ID: 7, Code: 0, Signal: null });
  assert.deepEqual(kinds(Sent), ['started', 'data', 'data', 'exit', 'close']);
});

test('output is passed back byte for byte, whatever is in it', () => {
  const { Helper, Sent, Children } = load();
  Helper.Handle(pipe());
  // Not text at all, and half a character at the end of a chunk.
  const Chunks = [Buffer.from([0x00, 0xff, 0xfe, 0x0a, 0x1b]), Buffer.from('é').subarray(0, 1)];
  for (const Chunk of Chunks) Children[0].stdout.emit('data', Chunk);
  assert.deepEqual(
    Sent.map((Message) => Buffer.from(Message.D, 'base64')),
    Chunks
  );
});

test('a program killed by a signal says which', () => {
  const { Helper, Sent, Children } = load();
  Helper.Handle(pipe());
  Children[0].emit('exit', null, 'SIGTERM');
  Children[0].emit('close', null, 'SIGTERM');
  assert.deepEqual(Sent, [
    { T: 'exit', ID: 1, Code: null, Signal: 'SIGTERM' },
    { T: 'close', ID: 1, Code: null, Signal: 'SIGTERM' },
  ]);
});

test('a program that could not be started is answered with why', () => {
  const { Helper, Sent } = load({
    Spawn() {
      throw new Error('spawn EACCES');
    },
  });
  Helper.Handle(pipe({ ID: 3 }));
  assert.deepEqual(Sent, [{ T: 'error', ID: 3, Message: 'spawn EACCES' }]);
  assert.equal(Helper.IsIdle(), true, 'nothing is kept for it');
});

test('a program the system reports as never started is answered and forgotten', () => {
  const { Helper, Sent, Children } = load({
    Spawn(File, Args, Options) {
      // As Node hands back a child for a program that is not there.
      const Child = createFakeChild(undefined);
      Object.assign(Child, { File, Args, Options });
      Children.push(Child);
      return Child;
    },
  });
  Helper.Handle(pipe({ ID: 3, File: '/no/such/program' }));
  Children[0].emit('error', new Error('spawn /no/such/program ENOENT'));
  assert.deepEqual(Sent, [{ T: 'error', ID: 3, Message: 'spawn /no/such/program ENOENT' }]);
  assert.equal(Helper.IsIdle(), true);
  // Its number is free again.
  Helper.Handle(pipe({ ID: 3 }));
  assert.equal(Children.length, 2);
});

test('an error from a program that is running is passed on, and it is still tracked', () => {
  const { Helper, Sent, Children } = load();
  Helper.Handle(pipe());
  Children[0].emit('spawn');
  Children[0].emit('error', new Error('kill EPERM'));
  assert.deepEqual(Sent.at(-1), { T: 'error', ID: 1, Message: 'kill EPERM' });
  assert.equal(Helper.IsIdle(), false, 'it ends when the system says it has');
  Children[0].emit('close', 0, null);
  assert.equal(Helper.IsIdle(), true);
});

test('a request to pipe a program that names none is answered with an error', () => {
  for (const File of [null, '', undefined, 42]) {
    const { Helper, Sent, Children } = load();
    Helper.Handle(pipe({ File }));
    assert.equal(Children.length, 0, String(File));
    assert.deepEqual(kinds(Sent), ['error'], String(File));
    assert.equal(Sent[0].ID, 1);
    assert.match(Sent[0].Message, /No program/);
  }
});

test('a program started with no folder named starts in the home of the account', () => {
  const { Helper, Children } = load();
  Helper.Handle(pipe({ ID: 1, Cwd: null }));
  Helper.Handle(pipe({ ID: 2, Cwd: '' }));
  Helper.Handle(pipe({ ID: 3, Cwd: '/srv/show' }));
  assert.deepEqual(
    Children.map((Child) => Child.Options.cwd),
    ['/root', '/root', '/srv/show']
  );
  // No home known: left to the system.
  const Homeless = load({ Identity: { Home: null, User: 'root', Shell: null } });
  Homeless.Helper.Handle(pipe({ Cwd: null }));
  assert.equal(Homeless.Children[0].Options.cwd, undefined);
});

// --- The environment a program gets ------------------------------------------

test('every program is told it runs as administrator', () => {
  for (const Platform of ['linux', 'darwin', 'win32']) {
    const { Helper, Children, Ptys } = load({ Platform });
    Helper.Handle(pipe({ ID: 1, Env: {} }));
    // Not something the client can say otherwise.
    Helper.Handle(pipe({ ID: 2, Env: { SHOWTRAK_ELEVATED: '0' } }));
    Helper.Handle(pty({ ID: 3, File: '/usr/bin/top', Env: { SHOWTRAK_ELEVATED: '' } }));
    Helper.Handle(pty({ ID: 4, File: null, Env: {} }));
    for (const Started of [...Children, ...Ptys]) {
      assert.equal(Started.Options.env.SHOWTRAK_ELEVATED, '1', Platform);
    }
    assert.equal(Children.length + Ptys.length, 4, Platform);
  }
});

test('on macOS and Linux a program is given the identity of the account that runs it', () => {
  for (const Platform of ['linux', 'darwin']) {
    const { Helper, Children } = load({ Platform });
    // What the client's own environment says: the user who is signed in.
    Helper.Handle(
      pipe({
        Env: { HOME: '/home/op', USER: 'op', LOGNAME: 'op', PATH: '/usr/bin', SHOW: 'Hamlet' },
      })
    );
    assert.deepEqual(
      Children[0].Options.env,
      {
        HOME: '/root',
        USER: 'root',
        LOGNAME: 'root',
        PATH: '/usr/bin',
        SHOW: 'Hamlet',
        SHOWTRAK_ELEVATED: '1',
      },
      Platform
    );
  }
});

test('where the account is not known, nothing is made up for it', () => {
  const { Helper, Children } = load({ Identity: { Home: null, User: null, Shell: null } });
  Helper.Handle(pipe({ Env: { HOME: '/home/op', USER: 'op' } }));
  assert.deepEqual(Children[0].Options.env, {
    HOME: '/home/op',
    USER: 'op',
    SHOWTRAK_ELEVATED: '1',
  });
});

test('on Windows the environment the client asked for is left as it is', () => {
  // The same account, elevated: its folders are already the right ones.
  const { Helper, Children } = load({
    Platform: 'win32',
    Env: { SUDO_USER: 'op', SUDO_UID: '501' },
    Identity: { Home: 'C:\\Users\\Administrator', User: 'Administrator', Shell: null },
  });
  const Asked = { USERPROFILE: 'C:\\Users\\op', HOME: 'C:\\Users\\op', USER: 'op', Path: 'C:\\W' };
  Helper.Handle(pipe({ File: 'C:\\Show\\start.cmd', Env: Asked }));
  assert.deepEqual(Children[0].Options.env, { ...Asked, SHOWTRAK_ELEVATED: '1' });
});

test("who asked is passed on the way sudo says it, from the helper's own environment", () => {
  const { Helper, Children } = load({
    Env: { SUDO_USER: 'op', SUDO_UID: '1000', SUDO_GID: '1000', SUDO_COMMAND: '/opt/x', A: 'b' },
  });
  // The client cannot say it was somebody else.
  Helper.Handle(pipe({ Env: { SUDO_USER: 'mallory', SUDO_UID: '0' } }));
  const { env } = Children[0].Options;
  assert.equal(env.SUDO_USER, 'op');
  assert.equal(env.SUDO_UID, '1000');
  assert.equal(env.SUDO_GID, '1000');
  // Nothing else of the helper's own environment goes with them.
  assert.equal('SUDO_COMMAND' in env, false);
  assert.equal('A' in env, false);
});

test('a helper that was not started by sudo adds nothing about who asked', () => {
  const { Helper, Children } = load({ Env: { SUDO_USER: '', PATH: '/usr/bin' } });
  Helper.Handle(pipe({ Env: {} }));
  assert.deepEqual(Children[0].Options.env, {
    HOME: '/root',
    USER: 'root',
    LOGNAME: 'root',
    SHOWTRAK_ELEVATED: '1',
  });
});

test('only names and text make it into the environment', () => {
  const { Helper, Children } = load({ Identity: { Home: null, User: null, Shell: null } });
  Helper.Handle(
    pipe({
      ID: 1,
      Env: { GOOD: 'yes', EMPTY: '', NUMBER: 42, NOTHING: null, LIST: ['a'], '': 'x', 'A=B': 'c' },
    })
  );
  assert.deepEqual(Children[0].Options.env, { GOOD: 'yes', EMPTY: '', SHOWTRAK_ELEVATED: '1' });
  // No environment sent at all, or something that is not one.
  for (const [Index, Env] of [undefined, null, 'PATH=/bin', 42].entries()) {
    Helper.Handle(pipe({ ID: 10 + Index, Env }));
    assert.deepEqual(Children.at(-1).Options.env, { SHOWTRAK_ELEVATED: '1' }, String(Env));
  }
});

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

// --- Stopping things ----------------------------------------------------------

test('a program is sent the signal asked for, when it is one of the four allowed', () => {
  const { Helper, Children } = load();
  Helper.Handle(pipe());
  for (const Signal of ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP']) {
    Helper.Handle({ T: 'kill', ID: 1, Signal });
  }
  assert.deepEqual(Children[0].killed, ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP']);
});

test('any other signal is not passed on: the program is just told to stop', () => {
  const { Helper, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  const Others = [undefined, null, 'SIGSTOP', 'SIGUSR1', 'SIGQUIT', 'sigkill', 'KILL', 9, 0, {}];
  for (const Signal of Others) {
    Helper.Handle({ T: 'kill', ID: 1, Signal });
    Helper.Handle({ T: 'kill', ID: 2, Signal });
  }
  Helper.Handle({ T: 'kill', ID: 1 });
  Helper.Handle({ T: 'kill', ID: 2 });
  const Plain = Array.from({ length: Others.length + 1 }, () => undefined);
  assert.deepEqual(Children[0].killed, Plain);
  assert.deepEqual(Ptys[0].killed, Plain);
});

test('a terminal on macOS and Linux is sent the allowed signals too', () => {
  for (const Platform of ['linux', 'darwin']) {
    const { Helper, Ptys } = load({ Platform });
    Helper.Handle(pty());
    for (const Signal of ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP']) {
      Helper.Handle({ T: 'kill', ID: 1, Signal });
    }
    assert.deepEqual(Ptys[0].killed, ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP'], Platform);
  }
});

test('a Windows terminal is closed, never signalled', () => {
  // A Windows pseudo-terminal takes no signals, and throws when handed one.
  const { Helper, Ptys, Children } = load({
    Platform: 'win32',
    Identity: { Home: 'C:\\Users\\op', User: 'op', Shell: 'C:\\Windows\\System32\\cmd.exe' },
  });
  Helper.Handle(pty({ ID: 1 }));
  Helper.Handle(pipe({ ID: 2, File: 'C:\\Show\\start.cmd' }));
  for (const Signal of ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP', 'SIGSTOP', undefined]) {
    Helper.Handle({ T: 'kill', ID: 1, Signal });
  }
  assert.deepEqual(
    Ptys[0].killed,
    Array.from({ length: 6 }, () => undefined)
  );
  // A program with pipes is Node's to stop, signal name and all.
  Helper.Handle({ T: 'kill', ID: 2, Signal: 'SIGKILL' });
  assert.deepEqual(Children[0].killed, ['SIGKILL']);
});

test('stopping is asking: the program is tracked until the system says it has gone', () => {
  const { Helper, Sent, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Sent.length = 0;
  Helper.Handle({ T: 'kill', ID: 1, Signal: 'SIGTERM' });
  Helper.Handle({ T: 'kill', ID: 2, Signal: 'SIGTERM' });
  assert.equal(Helper.IsIdle(), false);
  assert.deepEqual(Sent, [], 'nothing is reported that has not happened');
  // Still there to be told again.
  Helper.Handle({ T: 'kill', ID: 1, Signal: 'SIGKILL' });
  assert.deepEqual(Children[0].killed, ['SIGTERM', 'SIGKILL']);

  Children[0].emit('exit', null, 'SIGKILL');
  Children[0].emit('close', null, 'SIGKILL');
  Ptys[0].exit({ exitCode: 0, signal: 15 });
  assert.equal(Helper.IsIdle(), true);
});

// --- What is and is not a request ---------------------------------------------

test('a second request with a number already in use is ignored', () => {
  const { Helper, Sent, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pipe({ ID: 1, File: '/bin/other' }));
  Helper.Handle(pty({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Helper.Handle(pty({ ID: 2, File: '/bin/zsh' }));
  Helper.Handle(pipe({ ID: 2 }));
  assert.deepEqual(
    Children.map((Child) => Child.File),
    ['/usr/local/bin/start-show.sh']
  );
  assert.deepEqual(
    Ptys.map((Pty) => Pty.File),
    ['/bin/bash']
  );
  // The first of each is untouched, and nothing is said about the rest.
  assert.deepEqual(Sent, [{ T: 'started', ID: 2, Pid: Ptys[0].pid }]);
});

test('a number is free again once what had it has ended', () => {
  const { Helper, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Children[0].emit('exit', 0, null);
  // Something still holds its output open: not over yet.
  Helper.Handle(pipe({ ID: 1 }));
  assert.equal(Children.length, 1);
  Children[0].emit('close', 0, null);
  Helper.Handle(pipe({ ID: 1 }));
  assert.equal(Children.length, 2);

  Helper.Handle(pty({ ID: 2 }));
  Ptys[0].exit({ exitCode: 0 });
  Helper.Handle(pty({ ID: 2 }));
  assert.equal(Ptys.length, 2);
});

test('a request whose number is not a whole number is ignored', () => {
  const { Helper, Sent, Children, Ptys } = load();
  for (const ID of [undefined, null, '1', 1.5, NaN, Infinity, {}, [1]]) {
    Helper.Handle(pipe({ ID }));
    Helper.Handle(pty({ ID }));
  }
  assert.equal(Children.length, 0);
  assert.equal(Ptys.length, 0);
  assert.deepEqual(Sent, []);
  assert.equal(Helper.IsIdle(), true);
});

test('arguments that are not a list of text are answered with an error', () => {
  for (const Args of [undefined, null, '--now', 42, {}, ['--now', 7], [['--now']], [null]]) {
    const { Helper, Sent, Children, Ptys } = load();
    Helper.Handle(pipe({ ID: 1, Args }));
    Helper.Handle(pty({ ID: 2, Args }));
    assert.equal(Children.length + Ptys.length, 0, JSON.stringify(Args));
    assert.deepEqual(
      Sent.map((Message) => [Message.T, Message.ID]),
      [
        ['error', 1],
        ['error', 2],
      ],
      JSON.stringify(Args)
    );
    assert.match(Sent[0].Message, /arguments/i);
    assert.equal(Helper.IsIdle(), true);
  }
});

test('a request to start something that is neither kind is answered with an error', () => {
  for (const Kind of [undefined, null, 'shell', 'PTY', 'Pipe', 1]) {
    const { Helper, Sent, Children, Ptys } = load();
    Helper.Handle(pipe({ ID: 8, Kind }));
    assert.equal(Children.length + Ptys.length, 0, String(Kind));
    assert.deepEqual(kinds(Sent), ['error'], String(Kind));
    assert.equal(Sent[0].ID, 8);
  }
});

test('what is not a message at all is passed over without a word', () => {
  const { Helper, Sent, Children, Ptys } = load();
  assert.doesNotThrow(() => {
    for (const Message of [
      undefined,
      null,
      'spawn',
      42,
      [],
      {},
      { T: 'challenge', Nonce: 'ab', Version: 1 },
      { T: 'welcome', Proof: 'ab' },
      { T: 'something-new' },
      { T: 'something-new', ID: 1 },
      { ID: 1 },
    ]) {
      Helper.Handle(Message);
    }
  });
  assert.equal(Children.length + Ptys.length, 0);
  assert.deepEqual(Sent, []);
});

test('a client that cannot be written to is logged, and the work goes on', () => {
  const { Helper, Logged, Children } = load({
    Send() {
      throw new Error('write EPIPE');
    },
  });
  Helper.Handle(pipe());
  assert.doesNotThrow(() => {
    Children[0].emit('spawn');
    Children[0].stdout.emit('data', Buffer.from('still running\n'));
    Children[0].emit('exit', 0, null);
    Children[0].emit('close', 0, null);
  });
  assert.equal(Logged.length, 4);
  for (const Line of Logged) assert.match(Line, /write EPIPE/);
  assert.equal(Helper.IsIdle(), true);
});

// --- The client going away ------------------------------------------------------

test('when the client goes, its terminals end with it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Ptys } = load();
  Helper.Handle(pty({ ID: 1 }));
  Helper.Handle(pty({ ID: 2, File: '/bin/zsh' }));
  Helper.Handle({ T: 'pause', ID: 1 });
  Helper.Disconnect();
  for (const Pty of Ptys) {
    // Hung up on, the way closing a terminal window does it.
    assert.deepEqual(Pty.killed, [undefined]);
    // One held back for a reader that has gone is let run to its end.
    assert.equal(Pty.flow.at(-1), 'resume');
  }
  assert.equal(Helper.IsIdle(), false, 'until they have really gone');
  Ptys[0].exit({ exitCode: 0, signal: 1 });
  Ptys[1].exit({ exitCode: 0, signal: 1 });
  assert.equal(Helper.IsIdle(), true);
});

test('a shell that ignores the hang-up is killed once the grace period is over', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const Platform of ['linux', 'darwin']) {
    const { Helper, Ptys } = load({ Platform });
    Helper.Handle(pty({ ID: 1 }));
    Helper.Handle(pty({ ID: 2 }));
    Helper.Handle(pty({ ID: 3 }));
    Helper.Disconnect();
    // The first goes when asked; the second takes its time; the third never does.
    Ptys[0].exit({ exitCode: 0, signal: 1 });
    t.mock.timers.tick(GRACE_MS - 1);
    Ptys[1].exit({ exitCode: 0, signal: 1 });
    assert.deepEqual(
      Ptys.map((Pty) => Pty.killed),
      [[undefined], [undefined], [undefined]],
      `${Platform}: nothing is killed before the grace period is over`
    );
    t.mock.timers.tick(1);
    assert.deepEqual(
      Ptys.map((Pty) => Pty.killed),
      [[undefined], [undefined], [undefined, 'SIGKILL']],
      Platform
    );
    // Once, not again and again.
    t.mock.timers.tick(GRACE_MS * 10);
    assert.deepEqual(Ptys[2].killed, [undefined, 'SIGKILL'], Platform);
  }
});

test('on Windows a closed terminal is closed: nothing follows it up', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Ptys } = load({
    Platform: 'win32',
    Identity: { Home: 'C:\\Users\\op', User: 'op', Shell: 'C:\\Windows\\System32\\cmd.exe' },
  });
  Helper.Handle(pty());
  Helper.Disconnect();
  t.mock.timers.tick(GRACE_MS * 10);
  assert.deepEqual(Ptys[0].killed, [undefined]);
});

test('when the client goes, the programs it started are left to finish', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Children[0].emit('spawn');
  Helper.Disconnect();
  t.mock.timers.tick(GRACE_MS * 10);
  // One of them may have started the show.
  assert.deepEqual(Children[0].killed, []);
  assert.deepEqual(Ptys[0].killed, [undefined, 'SIGKILL']);
  Ptys[0].exit({ exitCode: 0, signal: 9 });
  assert.equal(Helper.IsIdle(), false, 'the helper stays for as long as the program runs');

  // Its output is still read, so it never blocks on a full pipe.
  assert.equal(Children[0].stdout.listenerCount('data'), 1);
  assert.equal(Children[0].stderr.listenerCount('data'), 1);
  assert.doesNotThrow(() => {
    Children[0].stdout.emit('data', Buffer.from('still going\n'));
    Children[0].stderr.emit('data', Buffer.from('still going\n'));
  });
  Children[0].emit('exit', 0, null);
  assert.equal(Helper.IsIdle(), false);
  Children[0].emit('close', 0, null);
  assert.equal(Helper.IsIdle(), true);
});

test('with only programs running, the client going starts no clock at all', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Children } = load();
  Helper.Handle(pipe());
  Helper.Disconnect();
  t.mock.timers.tick(GRACE_MS * 10);
  assert.deepEqual(Children[0].killed, []);
  assert.equal(Helper.IsIdle(), false);
});

test('nothing is sent once the client has gone', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Sent, Logged, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Helper.Disconnect();
  Sent.length = 0;

  Children[0].emit('spawn');
  Children[0].stdout.emit('data', Buffer.from('out\n'));
  Children[0].stderr.emit('data', Buffer.from('err\n'));
  Children[0].emit('error', new Error('kill EPERM'));
  Children[0].emit('exit', 0, null);
  Children[0].emit('close', 0, null);
  Ptys[0].data('logout\r\n');
  Ptys[0].exit({ exitCode: 0, signal: 1 });
  t.mock.timers.tick(GRACE_MS * 10);
  // Not even an answer to a request it should never have been handed.
  Helper.Handle(pipe({ ID: 3, Args: 'not a list' }));

  assert.deepEqual(Sent, []);
  assert.deepEqual(Logged, [], 'and not sending is not a failure to log');
  assert.equal(Helper.IsIdle(), true);
});

test('nothing new is started once the client has gone', () => {
  const { Helper, Children, Ptys } = load();
  Helper.Disconnect();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  assert.equal(Children.length, 0);
  assert.equal(Ptys.length, 0);
  assert.equal(Helper.IsIdle(), true);
});

test('the client going twice is the client going once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Ptys } = load();
  Helper.Handle(pty());
  Helper.Disconnect();
  Helper.Disconnect();
  assert.deepEqual(Ptys[0].killed, [undefined]);
  t.mock.timers.tick(GRACE_MS);
  assert.deepEqual(Ptys[0].killed, [undefined, 'SIGKILL']);
});

// --- Whether there is anything left to stay for ---------------------------------

test('a helper with nothing started is idle', () => {
  const { Helper } = load();
  assert.equal(Helper.IsIdle(), true);
  Helper.Disconnect();
  assert.equal(Helper.IsIdle(), true);
});

test('a program keeps the helper busy until nothing holds its output open', () => {
  const { Helper, Children } = load();
  Helper.Handle(pipe());
  assert.equal(Helper.IsIdle(), false);
  Children[0].emit('spawn');
  assert.equal(Helper.IsIdle(), false);
  // It has ended, and something it started still has its pipes.
  Children[0].emit('exit', 0, null);
  assert.equal(Helper.IsIdle(), false);
  Children[0].emit('close', 0, null);
  assert.equal(Helper.IsIdle(), true);
});

test('the helper is idle only when everything it started has ended', () => {
  const { Helper, Children, Ptys } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Helper.Handle(pipe({ ID: 3 }));
  Children[0].emit('close', 0, null);
  assert.equal(Helper.IsIdle(), false);
  Ptys[0].exit({ exitCode: 0 });
  assert.equal(Helper.IsIdle(), false);
  Children[1].emit('close', 1, null);
  assert.equal(Helper.IsIdle(), true);
});

// --- A client that is not keeping up ---------------------------------------------
// What has been sent and not yet read waits in the helper's memory, and the
// helper runs as administrator: a program that prints without end must wait
// for the client, not fill that memory.

// A helper whose client says, with every message, whether it is keeping up.
function loadWithRoom() {
  const State = { Room: true, Sent: [] };
  const Loaded = load({
    Send: (Message) => {
      State.Sent.push(Message);
      return State.Room;
    },
  });
  return { ...Loaded, State };
}

test('when the client is not keeping up, nothing more is read until it has caught up', () => {
  const { Helper, Children, Ptys, State } = loadWithRoom();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  Children[0].emit('spawn');
  Children[0].stdout.emit('data', Buffer.from('fine so far\n'));
  assert.deepEqual(Children[0].stdout.flow, []);
  assert.deepEqual(Ptys[0].flow, []);

  // This one is sent, and waits.
  State.Room = false;
  Children[0].stdout.emit('data', Buffer.from('too much\n'));
  assert.deepEqual(Children[0].stdout.flow, ['pause']);
  assert.deepEqual(Children[0].stderr.flow, ['pause']);
  assert.deepEqual(Ptys[0].flow, ['pause']);
  // What was already on its way out of the program still goes; nothing is
  // held twice.
  Children[0].stderr.emit('data', Buffer.from('and this\n'));
  assert.deepEqual(Children[0].stdout.flow, ['pause']);
  assert.equal(State.Sent.filter((Message) => Message.T === 'data').length, 3);

  // Something started meanwhile is held from the start.
  Helper.Handle(pipe({ ID: 3 }));
  assert.deepEqual(Children[1].stdout.flow, ['pause']);
  Helper.Handle(pty({ ID: 4 }));
  assert.deepEqual(Ptys[1].flow, ['pause']);

  State.Room = true;
  Helper.Drained();
  for (const Child of Children) {
    assert.deepEqual(Child.stdout.flow, ['pause', 'resume']);
    assert.deepEqual(Child.stderr.flow, ['pause', 'resume']);
  }
  for (const Pty of Ptys) assert.deepEqual(Pty.flow, ['pause', 'resume']);
  // Caught up once is caught up once.
  Helper.Drained();
  assert.deepEqual(Children[0].stdout.flow, ['pause', 'resume']);
});

test('a terminal the client itself is holding stays held when the helper has caught up', () => {
  const { Helper, Ptys, State } = loadWithRoom();
  Helper.Handle(pty({ ID: 1 }));
  Helper.Handle(pty({ ID: 2 }));
  // The Live Terminal's own flow control: the first is held by the client.
  Helper.Handle({ T: 'pause', ID: 1 });
  assert.deepEqual(Ptys[0].flow, ['pause']);

  State.Room = false;
  Ptys[1].data('a screenful');
  // Let go by the client while nothing can be sent: it waits for that too.
  Helper.Handle({ T: 'pause', ID: 2 });
  Helper.Handle({ T: 'resume', ID: 2 });
  assert.equal(Ptys[1].flow.at(-1), 'pause');

  State.Room = true;
  Helper.Drained();
  assert.equal(Ptys[0].flow.at(-1), 'pause', 'still held: the client has not let it go');
  assert.equal(Ptys[1].flow.at(-1), 'resume');
  Helper.Handle({ T: 'resume', ID: 1 });
  assert.equal(Ptys[0].flow.at(-1), 'resume');
});

test('once the client has gone, programs are read to their end again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Helper, Children, State } = loadWithRoom();
  Helper.Handle(pipe({ ID: 1 }));
  State.Room = false;
  Children[0].stdout.emit('data', Buffer.from('held\n'));
  assert.deepEqual(Children[0].stdout.flow, ['pause']);

  // Nothing is sent any more, so nothing waits: a program the script started
  // may hold these pipes for the rest of the show, and must never block on
  // them.
  Helper.Disconnect();
  assert.deepEqual(Children[0].stdout.flow, ['pause', 'resume']);
  assert.deepEqual(Children[0].stderr.flow, ['pause', 'resume']);
  State.Sent.length = 0;
  Children[0].stdout.emit('data', Buffer.from('read and dropped\n'));
  assert.deepEqual(State.Sent, []);
  assert.deepEqual(Children[0].stdout.flow, ['pause', 'resume']);
});

test('a client that says nothing about keeping up is taken to be keeping up', () => {
  // `Send` answering nothing at all (as it did before there was anything to
  // answer) holds nothing back.
  const { Helper, Children } = load();
  Helper.Handle(pipe());
  Children[0].stdout.emit('data', Buffer.from('x'));
  assert.deepEqual(Children[0].stdout.flow, []);
});

// --- Whose folders a program is pointed at -------------------------------------------

test('a program run as another account is not pointed at the folders of whoever uses the client', () => {
  const Theirs = {
    XDG_RUNTIME_DIR: '/run/user/1000',
    XDG_CONFIG_HOME: '/home/op/.config',
    XDG_CACHE_HOME: '/home/op/.cache',
    XDG_DATA_HOME: '/home/op/.local/share',
    XDG_STATE_HOME: '/home/op/.local/state',
    TMPDIR: '/var/folders/zz/op/T/',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  };
  const Kept = {
    PATH: '/usr/bin',
    DISPLAY: ':0',
    LANG: 'en_GB.UTF-8',
    SHOWTRAK_VAR_ROOM: 'Studio 1',
  };
  for (const Platform of ['linux', 'darwin']) {
    const { Helper, Children, Ptys } = load({ Platform });
    Helper.Handle(pipe({ ID: 1, Env: { ...Theirs, ...Kept } }));
    // A named program on a terminal keeps what the client asked for, less the same.
    Helper.Handle(pty({ ID: 2, File: '/usr/bin/top', Env: { ...Theirs, ...Kept } }));
    for (const Env of [Children[0].Options.env, Ptys[0].Options.env]) {
      for (const Name of Object.keys(Theirs))
        assert.equal(Env[Name], undefined, `${Platform} ${Name}`);
      for (const [Name, Value] of Object.entries(Kept))
        assert.equal(Env[Name], Value, `${Platform} ${Name}`);
      assert.equal(Env.HOME, '/root');
    }
  }
  // Windows: the same account, elevated. Its folders are its own.
  const Windows = load({ Platform: 'win32' });
  Windows.Helper.Handle(pipe({ Env: { ...Theirs, ...Kept } }));
  assert.equal(Windows.Children[0].Options.env.TMPDIR, Theirs.TMPDIR);
});
