const path = require('node:path');
const { EventEmitter } = require('node:events');

// The administrator helper's core (src/Modules/Elevation/helper-core.ts) with
// everything it would touch recorded, for the elevation-helper-core*.test.js
// files: `load` makes a helper whose processes and pseudo-terminals are
// recording fakes, and `pipe` and `pty` are the requests a client sends to
// start one of each.

const { CreateHelper } = require(
  path.join(__dirname, '..', '..', 'dist', 'Modules', 'Elevation', 'helper-core.js')
);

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
  Child.stdin = Object.assign(new EventEmitter(), {
    written: [],
    ended: false,
    write: (Data) => Child.stdin.written.push(Data),
    end: () => (Child.stdin.ended = true),
  });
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

module.exports = { createFakeChild, kinds, load, pipe, pty };
