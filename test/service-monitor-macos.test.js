const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks } = require('./test-helpers');

// launchd: what `launchctl print` printed on macOS 26.6, and property lists in
// folders of the test's own.

const DIST = path.join(__dirname, '..', 'dist', 'Modules', 'ServiceMonitor');

const SYSTEM = `com.apple.xpc.launchd.domain.system = {
	type = system
	service count = 443

	services = {
		   14000      - 	com.apple.IOUserBluetoothSerialDriver-0x10003dd41
		       0      - 	com.apple.backgroundassets.managed.relay.service
		       0      1 	com.audinate.dante.DanteUpdateHelper
		     420      - 	com.apple.runningboardd
		       0      0 	com.apple.tmp_cleaner
		       0     -9 	com.apple.idle
		   65499   (jt) 	com.apple.peopled
		   16630      5 	com.apple.threadradiod
		       0   (jt) 	com.apple.evicted
	}

	unmanaged processes = {
		   9      - 	com.example.not-this-one
	}

	disabled services = {
		"com.apple.ftpd" => disabled
		"com.docker.vmnetd" => enabled
		"com.audinate.dante.DanteVirtualSoundcard" => disabled
	}
}
`;
const GUI = `gui/501 = {
	services = {
		    1200      - 	application.com.google.Chrome.12345.67890
		    1300      - 	com.example.agent
	}

	disabled services = {
		"com.old.agent" => true
	}
}
`;

const plist = (Body) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>${Body}</dict>\n</plist>\n`;
const job = (Label, More = '') => plist(`<key>Label</key><string>${Label}</string>${More}`);

/** Three folders, a scripted launchctl, and the collector on top. */
function load(t) {
  const Root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-plists-'));
  t.after(() => fs.rmSync(Root, { recursive: true, force: true }));
  const Domains = { system: SYSTEM, gui: GUI };
  const Commands = [];
  const Macos = loadWithMocks(path.join(DIST, 'macos.js'), {
    './shared': {
      ...require(path.join(DIST, 'shared.js')),
      RunCommand: async (File, Args) => {
        Commands.push([File, ...Args]);
        assert.equal(File, '/bin/launchctl');
        const Text = Domains[Args[1].split('/')[0]];
        return Text === null ? [new Error('launchctl failed (113)'), null] : [null, Text];
      },
    },
  });
  const Folders = [
    { Path: path.join(Root, 'daemons'), Scope: 'system', BuiltIn: false },
    { Path: path.join(Root, 'agents'), Scope: 'user', BuiltIn: false },
    { Path: path.join(Root, 'apple'), Scope: 'system', BuiltIn: true },
  ];
  for (const { Path } of Folders) fs.mkdirSync(Path);
  Macos._internal.Reset(Folders);
  const write = (Name, Text, Options) => fs.writeFileSync(path.join(Root, Name), Text, Options);
  const collect = async () => {
    const [Failed, Reading] = await Macos.Collector.Collect();
    assert.equal(Failed, null);
    const Found = Object.fromEntries(Reading.Services.map((Entry) => [Entry.Name, Entry]));
    return { ...Reading, Found };
  };
  return { ...Macos, Domains, Commands, Root, write, collect };
}

// The desktop's services belong to an account other than root's.
const NOT_ROOT = { skip: process.getuid?.() === 0 || process.platform === 'win32' };

test('a domain: jobs, how they ended, and what is switched off', (t) => {
  const { ParseDomain } = load(t);
  const { Jobs, Disabled } = ParseDomain(SYSTEM);
  assert.equal(Jobs.length, 9);
  const Found = Object.fromEntries(Jobs.map((Job) => [Job.Label, [Job.Pid, Job.ExitCode]]));
  assert.deepEqual(Found['com.audinate.dante.DanteUpdateHelper'], [null, 1]);
  assert.deepEqual(Found['com.apple.tmp_cleaner'], [null, 0]);
  assert.deepEqual(Found['com.apple.peopled'], [65499, null]);
  assert.equal(Disabled.get('com.apple.ftpd'), true);
  assert.equal(Disabled.get('com.docker.vmnetd'), false);
  // Applications are not services, and older versions say true for disabled.
  const Own = ParseDomain(GUI);
  assert.deepEqual(
    Own.Jobs.map((Job) => Job.Label),
    ['com.example.agent']
  );
  assert.equal(Own.Disabled.get('com.old.agent'), true);
  assert.throws(() => ParseDomain('Bad request.\n'));
});

test('a property list says how its job starts', (t) => {
  const { ReadJobFile } = load(t);
  const startup = (Body) => ReadJobFile(job('com.x', Body)).Startup;
  assert.equal(startup('<key>RunAtLoad</key><true/>'), 'automatic');
  assert.equal(startup('<key>KeepAlive</key><true/>'), 'automatic');
  assert.equal(
    startup('<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>'),
    'automatic'
  );
  assert.equal(startup('<key>RunAtLoad</key><false/><key>KeepAlive</key><false/>'), 'manual');
  assert.equal(startup('<key>StartInterval</key><integer>60</integer>'), 'manual');
  // Nested keys are not the job's own, whatever comes before or after them.
  const Nested = ReadJobFile(
    plist(`<!-- <key>Label</key><string>commented</string> -->
      <key>MachServices</key><dict><key>Label</key><string>inner</string><key>Empty</key><dict/></dict>
      <key>ProgramArguments</key><array><string>/bin/sh</string><string/></array>
      <key>Stamp</key><date>2026-01-01T00:00:00Z</date><key>Blob</key><data>AAAA</data>
      <key>Label</key><string>com.a&amp;b.&#x65;</string><key>Disabled</key><true/>`)
  );
  assert.deepEqual(Nested, {
    Label: 'com.a&b.e',
    Startup: 'manual',
    SwitchedOff: true,
    ForDesktop: true,
  });
  assert.equal(ReadJobFile('<plist version="1.0"><dict/></plist>'), null);
  assert.equal(ReadJobFile('bplist00'), null);
});

test('a binary property list, whole and damaged', (t) => {
  const { ReadJobFile } = load(t);
  // {Label: "com.x", KeepAlive: {SuccessfulExit: false}, LimitLoadToSessionType: ["Aqua", "é"],
  //  Interval: 300}, as Python's plistlib writes it.
  const Data = Buffer.from(
    '62706c6973743030d4010203040506090c554c6162656c594b656570416c6976655f10164c696d69744c6f6164546f53657373696f6e5479706558496e74657276616c55636f6d2e78d107085e5375636365737366756c4578697408a20a0b54417175616100e911012c081117213a43494c5b5c5f64670000000000000101000000000000000d0000000000000000000000000000006a',
    'hex'
  );
  assert.deepEqual(ReadJobFile(Data), {
    Label: 'com.x',
    Startup: 'automatic',
    SwitchedOff: false,
    ForDesktop: true,
  });
  // Cut short or changed anywhere, it is refused or read, never an error.
  for (let At = 0; At < Data.length; At++) {
    ReadJobFile(Data.subarray(0, At));
    for (const Byte of [0x00, 0x7f, 0xff]) {
      const Damaged = Buffer.from(Data);
      Damaged[At] = Byte;
      ReadJobFile(Damaged);
    }
  }
  assert.equal(ReadJobFile(Data.subarray(0, 60)), null);
});

test('what is loaded and what could be, together', NOT_ROOT, async (t) => {
  const { write, collect, Commands } = load(t);
  write(
    'daemons/dvs.plist',
    job('com.audinate.dante.DanteVirtualSoundcard', '<key>RunAtLoad</key><true/>')
  );
  write('daemons/com.docker.vmnetd.plist', job('com.docker.vmnetd', '<key>RunAtLoad</key><true/>'));
  write('daemons/helper.plist', job('com.audinate.dante.DanteUpdateHelper'));
  write('daemons/empty.plist', '<plist version="1.0"><dict/></plist>');
  write(
    'daemons/binary.plist',
    Buffer.from(
      '62706c6973743030d10102554c6162656c5f1012636f6d2e6578616d706c652e62696e617279080b110000000000000101000000000000000300000000000000000000000000000026',
      'hex'
    )
  );
  write('agents/com.example.agent.plist', job('com.example.agent', '<key>KeepAlive</key><true/>'));
  write(
    'agents/login.plist',
    job('com.login', '<key>LimitLoadToSessionType</key><array><string>LoginWindow</string></array>')
  );
  write('apple/com.apple.ftpd.plist', job('com.apple.ftpd'));
  write('apple/com.openssh.sshd.plist', job('com.openssh.sshd'));
  write(
    'apple/com.apple.other-name.plist',
    Buffer.from(
      '62706c6973743030d10102554c6162656c5f1010636f6d2e6170706c652e62696e617279080b110000000000000101000000000000000300000000000000000000000000000024',
      'hex'
    )
  );

  const { Found, Hidden, AdministratorEveryMs } = await collect();
  assert.equal(Hidden, false);
  assert.equal(AdministratorEveryMs, null);
  const short = (Name) => {
    const { Scope, State, Startup, ExitCode, BuiltIn } = Found[Name];
    return [Scope, State, Startup, ExitCode, !!BuiltIn];
  };
  // Installed and not loaded: exactly what an operator wants to be told.
  assert.deepEqual(short('com.audinate.dante.DanteVirtualSoundcard'), [
    'system',
    'stopped',
    'disabled',
    null,
    false,
  ]);
  assert.deepEqual(short('com.docker.vmnetd'), ['system', 'stopped', 'automatic', null, false]);
  assert.deepEqual(short('com.audinate.dante.DanteUpdateHelper'), [
    'system',
    'failed',
    'manual',
    1,
    false,
  ]);
  assert.deepEqual(short('com.example.agent'), ['user', 'running', 'automatic', null, false]);
  assert.deepEqual(short('com.example.binary'), ['system', 'stopped', 'manual', null, false]);
  assert.deepEqual(short('com.apple.threadradiod'), ['system', 'running', null, null, true]);
  assert.deepEqual(short('com.apple.idle'), ['system', 'stopped', null, -9, true]);
  assert.deepEqual(short('com.apple.evicted'), ['system', 'stopped', null, null, true]);
  assert.deepEqual(short('com.apple.ftpd'), ['system', 'stopped', 'disabled', null, true]);
  assert.deepEqual(short('com.openssh.sshd'), ['system', 'stopped', 'manual', null, true]);
  assert.deepEqual(short('com.apple.binary'), ['system', 'stopped', 'manual', null, true]);
  assert.equal(Found['com.login'], undefined);
  assert.equal(Found['empty'], undefined);

  // The files are read once, and again when one changes.
  Commands.length = 0;
  await collect();
  assert.deepEqual(
    Commands.map(([File]) => File),
    ['/bin/launchctl', '/bin/launchctl']
  );
  write('daemons/helper.plist', job('com.renamed.helper', '<key>RunAtLoad</key><true/>'));
  const Changed = await collect();
  assert.equal(Changed.Found['com.renamed.helper'].State, 'stopped');
});

test("root's own property list is asked for as administrator, once", NOT_ROOT, async (t) => {
  const { write, collect, Collector } = load(t);
  write('daemons/com.apple.runningboardd.plist', job('x'), { mode: 0 });
  write('daemons/vendor.plist', job('x'), { mode: 0 });
  const Before = await collect();
  assert.equal(Before.AdministratorEveryMs, 30_000);
  assert.equal(Before.Found.vendor.State, 'unknown');
  assert.equal(Before.Found.vendor.NeedsAdministrator, true);
  // Loaded: launchctl says all there is to know about it.
  assert.equal(Before.Found['com.apple.runningboardd'].State, 'running');
  assert.equal(Before.Found['com.apple.runningboardd'].NeedsAdministrator, undefined);

  // What the administrator could not read either is still there, and still unread.
  await Collector.ReadAsAdministrator(async (_File, Args) => [
    null,
    `\nshowtrak-file:${Args[4]}\n${Args[4]}: could not be read\n`,
  ]);
  const Still = await collect();
  assert.equal(Still.Found.vendor.NeedsAdministrator, true);
  assert.equal(Still.AdministratorEveryMs, 30_000);

  let Asked = null;
  await Collector.ReadAsAdministrator(async (File, Args) => {
    Asked = [File, ...Args];
    const Files = Args.slice(3);
    return [
      null,
      Files.map((Name) => {
        const Label = Name.endsWith('vendor.plist')
          ? 'com.vendor.daemon'
          : 'com.apple.runningboardd';
        return `\nshowtrak-file:${Name}\n${job(Label, '<key>RunAtLoad</key><true/>')}`;
      }).join(''),
    ];
  });
  assert.equal(Asked[0], '/bin/sh');
  assert.equal(Asked.length, 6, 'the names are arguments, never part of the script');
  Collector.ForgetAdministrator();
  const After = await collect();
  assert.equal(After.Hidden, true);
  assert.equal(After.AdministratorEveryMs, null);
  assert.equal(After.Found.vendor, undefined);
  assert.equal(After.Found['com.vendor.daemon'].State, 'stopped');
  assert.equal(After.Found['com.vendor.daemon'].Startup, 'automatic');
});

test('launchctl failing is an error; no desktop is not', NOT_ROOT, async (t) => {
  const { Domains, Collector, collect, _internal } = load(t);
  Domains.gui = null;
  assert.equal((await collect()).Found['com.example.agent'], undefined);
  _internal.Reset([]);
  Domains.gui = GUI;
  assert.equal((await collect()).Found['com.example.agent'].State, 'running');
  Domains.gui = null;
  assert.equal(
    (await collect()).Found['com.example.agent'].State,
    'unknown',
    'it was there before'
  );
  Domains.system = null;
  assert.match((await Collector.Collect())[0].message, /launchctl failed/);
});

test('the script that prints the files keeps each apart', NOT_ROOT, async (t) => {
  // In a real shell, with a plutil that prints the name it was given.
  const { write, Collector, collect } = load(t);
  write("daemons/it's $(one).plist", '', { mode: 0 });
  write('daemons/two.plist', '', { mode: 0 });
  await collect();
  await Collector.ReadAsAdministrator((File, [Flag, Script, ...Names]) => {
    const Real = '/usr/bin/plutil -convert xml1 -o - "$F"';
    assert.ok(Script.includes(Real));
    const Fake = Script.replace(
      Real,
      `printf '<plist version="1.0"><dict><key>Label</key><string>%s!</string></dict></plist>' "\${F##*/}"`
    );
    return new Promise((resolve) =>
      execFile(File, [Flag, Fake, ...Names], (Err, Text) => resolve([Err, Text]))
    );
  });
  const { Found, AdministratorEveryMs } = await collect();
  assert.equal(AdministratorEveryMs, null);
  assert.equal(Found["it's $(one).plist!"].State, 'stopped');
  assert.equal(Found['two.plist!'].State, 'stopped');
});
