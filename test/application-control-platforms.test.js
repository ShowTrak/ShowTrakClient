const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks, createSilentLogger, createNoElevation } = require('./test-helpers');

// How each platform closes, ends and opens an application. Linux with real
// processes, where the tests run on it; Windows and macOS up to the commands.

const DIST = path.join(__dirname, '..', 'dist', 'Modules', 'ProcessMonitor');
const loggerStub = { CreateLogger: () => createSilentLogger() };
const OnLinux = { skip: process.platform !== 'linux' && 'needs Linux' };

function folder(t, Name = 'st-ctl-') {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), Name));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  return Dir;
}

// --- Linux ------------------------------------------------------------------

function loadLinux(t, Home = folder(t)) {
  return loadWithMocks(path.join(DIST, 'index.js'), {
    '../Logger': loggerStub,
    '../Broadcast': { Manager: { emit() {}, on() {} } },
    '../AppData': { Manager: { Initialize() {}, GetProfileDirectory: () => Home } },
    '../ServerCapabilities': { Manager: { SupportsDeltas: () => true } },
    '../Elevation': createNoElevation(),
  }).Manager;
}

/** A program that keeps running; `Trap` is what it does when it is asked to end. */
function program(t, Name, Trap = 'exit 0') {
  const File = path.join(folder(t), Name);
  fs.writeFileSync(
    File,
    `#!/bin/sh\ntrap '${Trap}' TERM\necho "$$" >> "$0.pids"\nwhile :; do sleep 0.1; done\n`
  );
  fs.chmodSync(File, 0o755);
  const Pids = () =>
    fs.existsSync(`${File}.pids`)
      ? fs.readFileSync(`${File}.pids`, 'utf8').trim().split('\n').map(Number)
      : [];
  const Alive = () =>
    Pids().filter((Pid) => {
      try {
        process.kill(Pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  t.after(() => Alive().forEach((Pid) => process.kill(Pid, 'SIGKILL')));
  return { File, Alive, Run: () => spawn(File, { stdio: 'ignore' }) };
}

test(
  'Linux: a program is stopped, started without the client as its parent, and restarted',
  OnLinux,
  async (t) => {
    const Manager = loadLinux(t);
    const Name = `s'h "ow`;
    const App = program(t, Name);
    App.Run();
    App.Run();
    while (App.Alive().length < 2) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(await Manager.Control({ Name, Action: 'stop' }, false), {
      Success: true,
      Error: null,
    });
    assert.equal(App.Alive().length, 0, 'both instances');
    assert.equal((await Manager.Control({ Name, Action: 'start' }, false)).Error, null);
    const [First] = App.Alive();
    assert.equal(App.Alive().length, 1);
    assert.equal((await Manager.Control({ Name, Action: 'restart' }, false)).Error, null);
    assert.equal(App.Alive().length, 1);
    assert.notEqual(App.Alive()[0], First);
    assert.equal((await Manager.Control({ Name, Action: 'force-stop' }, false)).Error, null);
    assert.equal(App.Alive().length, 0);

    fs.rmSync(App.File);
    assert.match(
      (await Manager.Control({ Name, Action: 'start' }, false)).Error,
      /cannot be started: it is no longer installed on this client/
    );
  }
);

test(
  'Linux: one that does not listen is still running after ten seconds, until it is forced',
  OnLinux,
  async (t) => {
    const Manager = loadLinux(t);
    const App = program(t, 'st-stubborn', ':');
    App.Run();
    while (!App.Alive().length) await new Promise((resolve) => setTimeout(resolve, 20));
    const Asked = await Manager.Control({ Name: 'st-stubborn', Action: 'stop' }, false);
    assert.equal(Asked.StillRunning, true);
    assert.equal(App.Alive().length, 1);
    assert.equal(
      (await Manager.Control({ Name: 'st-stubborn', Action: 'force-stop' }, false)).Error,
      null
    );
    assert.equal(App.Alive().length, 0);
  }
);

test(
  'Linux: neither what the client runs in, nor the desktop, nor a ShowTrak Server is stopped',
  OnLinux,
  async (t) => {
    const { Controls } = loadWithMocks(path.join(DIST, 'linux-control.js'), {
      '../Logger': loggerStub,
    });
    const Parent = fs.readFileSync(`/proc/${process.ppid}/comm`, 'utf8').trim();
    assert.match(await Controls.WhyNotStopped(Parent), /ShowTrak Client runs in/);
    for (const Name of ['Xorg', 'pipewire', 'wireplumber', 'kwin_wayland', 'gnome-session-b']) {
      assert.match(await Controls.WhyNotStopped(Name), /part of the desktop/);
    }
    assert.match(await Controls.WhyNotStopped('showtrak-server'), /ShowTrak itself/);
    assert.equal(await Controls.WhyNotStopped('some-other-app'), null);
    void t;
  }
);

test('Linux: an interpreter is not opened by itself, its desktop entry is', OnLinux, (t) => {
  const { Controls } = loadWithMocks(path.join(DIST, 'linux-control.js'), {
    '../Logger': loggerStub,
  });
  const Entry = path.join(folder(t), 'a.desktop');
  fs.writeFileSync(Entry, '[Desktop Entry]\nExec=python3 /opt/show.py\n');
  const Python = fs.realpathSync('/usr/bin/python3');
  assert.match(Controls.WhyNotOpened({ Path: Python }), /it runs in python3/);
  assert.equal(Controls.WhyNotOpened({ Path: Python, Entry }), null);
  fs.rmSync(Entry);
  assert.match(Controls.WhyNotOpened({ Path: Python, Entry }), /it runs in python3/);
  assert.match(Controls.WhyNotOpened({ Path: '/nowhere' }), /no longer installed/);
});

test('Linux: the command of a desktop entry, without the places for files', () => {
  const { EntryCommand } = loadWithMocks(path.join(DIST, 'linux-control.js'), {
    '../Logger': loggerStub,
  });
  const Exec = (Line, More = '') =>
    EntryCommand(
      `[Desktop Entry]\nName=X\nExec=${Line}\n${More}\n[Desktop Action new]\nExec=other\n`
    );
  assert.deepEqual(Exec('firefox %u'), { Command: ['firefox'], Folder: null });
  assert.deepEqual(Exec('"/opt/My App/run" --kiosk %F', 'Path=/opt/My App'), {
    Command: ['/opt/My App/run', '--kiosk'],
    Folder: '/opt/My App',
  });
  assert.deepEqual(Exec('sh -c "echo \\\\"a 100%%\\\\""').Command, ['sh', '-c', 'echo "a 100%"']);
  assert.equal(Exec('htop', 'Terminal=true'), null);
  assert.equal(EntryCommand('[Desktop Entry]\nName=X\n[Desktop Action a]\nExec=y\n'), null);
});

// --- Windows ----------------------------------------------------------------

/** The Windows controls with a scripted PowerShell; answers what it was asked, decoded. */
function loadWindows(Answers) {
  const Calls = [];
  const Decode = (Script) =>
    Script.slice(Script.lastIndexOf('[ShowTrak.ApplicationControl]::')).replace(
      /\(\[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('([^']*)'\)\)\)/g,
      (_All, Encoded) => JSON.stringify(Buffer.from(Encoded, 'base64').toString('utf8'))
    );
  const Module = loadWithMocks(path.join(DIST, 'windows-control.js'), {
    '../Logger': loggerStub,
    '../PowerShell': {
      Hosts: { Desktop: {} },
      RunPowerShell: async (_Host, Script) => {
        Calls.push(['host', Decode(Script)]);
        return [null, `${Answers.shift()}\r\n`];
      },
    },
  });
  const Run = async (File, Args) => {
    Calls.push(['administrator', Decode(Args.at(-1)), File, Args]);
    return { Code: 0, Output: `${Answers.shift()}\r\n`, Errors: '' };
  };
  return { ...Module, Calls, Run };
}

test('Windows: a name is only ever text, and an administrator instance goes through the helper', async () => {
  const { Controls, Calls, Run, _constants } = loadWindows(['ok 12 13', 'ok', 'error 5']);
  const Name = `Sh'ow"); $x`;
  assert.deepEqual(await Controls.Close(Name, null), { Failure: null, Pids: [12, 13] });
  assert.deepEqual(await Controls.End(Name, Run), { Failure: null, Pids: [] });
  assert.deepEqual(await Controls.End('A', null), { Failure: 'Windows refused access', Pids: [] });
  assert.deepEqual(
    Calls.map(([Where, Call]) => [Where, Call]),
    [
      ['host', `[ShowTrak.ApplicationControl]::Close(${JSON.stringify(Name)})`],
      ['administrator', `[ShowTrak.ApplicationControl]::End(${JSON.stringify(Name)})`],
      ['host', '[ShowTrak.ApplicationControl]::End("A")'],
    ]
  );
  const [, , File, Args] = Calls[1];
  assert.match(File, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
  assert.ok(File.length + Args.join(' ').length < 30_000, 'a command line holds 32,767 characters');
  assert.doesNotMatch(Args.at(-1), /["\n]/, 'nothing that has to be quoted');
  assert.doesNotMatch(_constants.PRELUDE.Script, /\n/, 'the host reads one line');
});

test('Windows: a program that wants administrator rights gets them from the helper, or is refused', async () => {
  const Source = { Path: 'C:\\Show Apps\\show.exe' };
  const Allowed = loadWindows(['error 740', 'ok 99']);
  assert.deepEqual(await Allowed.Controls.Open(Source, () => Allowed.Run), {
    Failure: null,
    Pid: 99,
  });
  assert.deepEqual(
    Allowed.Calls.map(([Where, Call]) => [Where, Call]),
    ['host', 'administrator'].map((Where) => [
      Where,
      '[ShowTrak.ApplicationControl]::Open("C:\\\\Show Apps\\\\show.exe", "C:\\\\Show Apps")',
    ])
  );
  const Refused = loadWindows(['error 740']);
  assert.deepEqual(await Refused.Controls.Open(Source, () => 'no helper here'), {
    Failure: 'no helper here',
    Pid: null,
  });
  const Plain = loadWindows(['ok 7']);
  await Plain.Controls.Open(Source, () => assert.fail('rights are not asked about'));
});

test('Windows: Store apps are opened by their id, and errors are in words', async () => {
  const { Controls, Calls } = loadWindows(['ok 7', 'error -2144927149', 'error 2']);
  const Source = { Path: 'C:\\x\\Calculator.exe', AppId: 'Microsoft.WindowsCalculator_8we!App' };
  assert.equal(Controls.WhyNotOpened(Source), null);
  assert.equal((await Controls.Open(Source)).Failure, null);
  assert.equal(Calls[0][1], `[ShowTrak.ApplicationControl]::Activate("${Source.AppId}")`);
  assert.match((await Controls.Open(Source)).Failure, /^Windows error 0x80270253$/);
  assert.match((await Controls.Open({ Path: 'C:\\x.exe' })).Failure, /no longer installed/);
  assert.match(Controls.WhyNotStopped('explorer'), /part of Windows/);
  assert.match(Controls.WhyNotStopped('ShowTrak Server'), /ShowTrak itself/);
  assert.equal(Controls.WhyNotStopped('QLab'), null);
});

test('Windows sample: what to open and who is administrator are read from the answer', () => {
  const { ParseWindowsApplications } = loadWithMocks(path.join(DIST, 'samplers.js'), {
    '../Logger': loggerStub,
  });
  const { Processes } = ParseWindowsApplications(
    JSON.stringify({
      Processes: [
        { Name: 'a', Responding: true, Path: 'C:\\a.exe' },
        { Name: 'b', Responding: true, Administrator: true },
        { Name: 'ApplicationFrameHost', Responding: true, Path: 'C:\\afh.exe' },
        { Name: 'ApplicationFrameHost', Responding: true, Path: 'C:\\afh.exe', AppId: 'calc!App' },
      ],
      Foreground: null,
      Shim: true,
    })
  );
  assert.deepEqual(Processes, [
    { Name: 'a', Responding: true, Source: { Path: 'C:\\a.exe' } },
    { Name: 'b', Responding: true, Administrator: true },
    { Name: 'ApplicationFrameHost', Responding: true },
    {
      Name: 'ApplicationFrameHost',
      Responding: true,
      Source: { Path: 'C:\\afh.exe', AppId: 'calc!App' },
    },
  ]);
});

// --- macOS ------------------------------------------------------------------

function loadMac(Answer, Source = null) {
  const Calls = [];
  const { Controls } = loadWithMocks(path.join(DIST, 'macos-control.js'), {
    '../Logger': loggerStub,
    './known': { Recall: () => Source },
    './samplers': {
      MacInstances: () => ['ASN:0x0-0x1', 'ASN:0x0-0x2'],
      execFileAsync: async (File, Args) => {
        Calls.push([File, Args]);
        return Answer(File, Args);
      },
    },
  });
  return { Controls, Calls };
}

test('macOS: every instance is asked to quit by its process, and opened by its bundle', async () => {
  const { Controls, Calls } = loadMac((File, Args) =>
    File === 'lsappinfo' ? [null, `"pid"=${Args[3].slice(-1)}01\n`] : [null, 'refused 0\n']
  );
  assert.deepEqual(await Controls.Close('QLab', null), { Failure: null, Pids: [] });
  const [File, Args] = Calls.at(-1);
  assert.equal(File, 'osascript');
  assert.deepEqual(Args.slice(-2), ['101', '201']);
  await Controls.Open({ Path: '/Applications/QLab.app' });
  assert.deepEqual(Calls.at(-1), ['open', ['/Applications/QLab.app']]);
});

test('macOS: a refusal is said, and what is part of macOS is not stopped', async () => {
  const Refusing = loadMac((File) =>
    File === 'lsappinfo' ? [null, 'pid = 9 '] : [null, 'refused 1']
  );
  assert.match((await Refusing.Controls.Close('QLab', null)).Failure, /could not ask it to quit/);
  const Lost = loadMac(() => [new Error('no'), '']);
  assert.match((await Lost.Controls.End('QLab', null)).Failure, /which process/);
  const Finder = loadMac(() => [null, ''], { Path: '/System/Library/CoreServices/Finder.app' });
  assert.match(Finder.Controls.WhyNotStopped('Finder'), /part of macOS/);
  const Sharing = loadMac(() => [null, ''], {
    Path: '/System/Library/CoreServices/Applications/Screen Sharing.app',
  });
  assert.equal(Sharing.Controls.WhyNotStopped('Screen Sharing'), null);
});
