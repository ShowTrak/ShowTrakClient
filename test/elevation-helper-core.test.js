const test = require('node:test');
const assert = require('node:assert/strict');

// Covers src/Modules/Elevation/helper-core.ts: what the administrator helper
// does with what the client asks of it - start a program with its output piped
// back, start a shell on a pseudo-terminal, pass input on, stop things - and
// what it leaves running when the client goes away. Processes and
// pseudo-terminals are recording fakes: nothing is started, as root or at all.

// This file: programs with their output piped back, and the environment and
// folders a program is given. Shells on a pseudo-terminal, what is and is not a
// request, and the client going away have files of their own
// (elevation-helper-core-terminals, -requests, -client-gone).

const {
  createFakeChild,
  kinds,
  load,
  pipe,
  pty,
} = require('./helpers/elevation-helper-core-harness');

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
  assert.equal(Child.Options.windowsVerbatimArguments, false);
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

test('arguments that are quoted already are handed to the program as they are', () => {
  const { Helper, Children } = load({ Platform: 'win32' });
  Helper.Handle(pipe({ File: 'cmd.exe', Args: ['/s', '/c', '"run.bat"'], Verbatim: true }));
  assert.equal(Children[0].Options.windowsVerbatimArguments, true);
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

// --- Programs that are spoken to --------------------------------------------

test('only a program that listens is spoken to, and it hears when that is over', () => {
  const { Helper, Children } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pipe({ ID: 2, Listens: true }));
  for (const ID of [1, 2]) {
    Helper.Handle({ T: 'input', ID, Data: 'list\n' });
    Helper.Handle({ T: 'input', ID, Data: 7 });
    Helper.Handle({ T: 'end', ID });
  }
  assert.deepEqual(
    Children.map(({ stdin }) => [stdin.written, stdin.ended]),
    [
      [[], false],
      [['list\n'], true],
    ]
  );
});

test('a program that listens is told to end when the client goes', () => {
  const { Helper, Children } = load();
  Helper.Handle(pipe({ ID: 1 }));
  Helper.Handle(pipe({ ID: 2, Listens: true }));
  Helper.Disconnect();
  assert.deepEqual(
    Children.map(({ stdin }) => stdin.ended),
    [false, true]
  );
});
