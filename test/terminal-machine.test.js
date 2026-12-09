const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Terminal/machine.ts: what a Live Terminal has to ask the
// machine about, and how the answers are read.

const { ParseElevatedGroups, ParseSudoMode, ParseWslQuery, ProbeMachine } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'Terminal', 'machine.js')
);

const LXSS = [
  '',
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{0f1c6a2e-7b0c-4a54-9d6a-1b2c3d4e5f60}',
  '    DistributionName    REG_SZ    Ubuntu-24.04',
  '',
  'End of search: 1 match(es) found.',
  '',
].join('\r\n');

test('a WSL distribution in the registry is recognised, and its absence too', () => {
  assert.equal(ParseWslQuery(LXSS), true);
  assert.equal(ParseWslQuery('End of search: 0 match(es) found.\r\n'), false);
  // WSL switched on, nothing installed: the key is there with no distribution.
  assert.equal(
    ParseWslQuery(
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\r\n' +
        '    DefaultVersion    REG_DWORD    0x2\r\n'
    ),
    false
  );
  assert.equal(ParseWslQuery('    DistributionName    REG_SZ    \r\n'), false);
  assert.equal(ParseWslQuery(''), false);
  assert.equal(ParseWslQuery(undefined), false);
});

const GROUPS_NORMAL = [
  '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
  '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"',
  '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""',
].join('\r\n');
const GROUPS_ELEVATED = GROUPS_NORMAL.replace(
  '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""',
  '"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""'
);
const sudoMode = (Value) =>
  [
    '',
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Sudo',
    `    Enabled    REG_DWORD    0x${Value.toString(16)}`,
    '',
  ].join('\r\n');

// A Windows that answers each question from a table, and fails the rest the
// way reg.exe does for a key that is not there.
function windows(Answers) {
  const Calls = [];
  const Run = async (File, Args) => {
    Calls.push([File, Args]);
    const Key = Args.find((Arg) => /^HK/.test(Arg)) || path.win32.basename(File);
    if (Key in Answers) return Answers[Key];
    throw new Error('ERROR: The system was unable to find the specified registry key or value.');
  };
  return { Calls, Run };
}
const LXSS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss';
const SUDO_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Sudo';
const SUDO_POLICY_KEY = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Sudo';

test('Windows is asked through its own tools, from the system folder', async () => {
  const { Calls, Run } = windows({ [LXSS_KEY]: LXSS, 'whoami.exe': GROUPS_NORMAL });
  const Facts = await ProbeMachine('win32', { SystemRoot: 'D:\\Win' }, Run);
  assert.deepEqual(Facts, { Wsl: true, Elevated: false, SudoInline: false });
  assert.deepEqual(Calls, [
    ['D:\\Win\\System32\\reg.exe', ['query', LXSS_KEY, '/s', '/v', 'DistributionName']],
    ['D:\\Win\\System32\\whoami.exe', ['/groups', '/fo', 'csv', '/nh']],
    ['D:\\Win\\System32\\reg.exe', ['query', SUDO_KEY, '/v', 'Enabled']],
    ['D:\\Win\\System32\\reg.exe', ['query', SUDO_POLICY_KEY, '/v', 'Enabled']],
  ]);
});

test('a machine that has nothing, or cannot be asked, offers nothing extra', async () => {
  const Nothing = { Wsl: false, Elevated: false, SudoInline: false };
  assert.deepEqual(await ProbeMachine('win32', {}, windows({}).Run), Nothing);
  assert.deepEqual(await ProbeMachine('win32', {}, async () => ''), Nothing);
});

test('an app running as administrator is told from one that is not, in any language', async () => {
  assert.equal(ParseElevatedGroups(GROUPS_NORMAL), false);
  assert.equal(ParseElevatedGroups(GROUPS_ELEVATED), true);
  // A service: the system level, above high.
  assert.equal(ParseElevatedGroups('"x","Label","S-1-16-16384",""'), true);
  // German Windows names the group differently; the number is the same.
  assert.equal(
    ParseElevatedGroups(
      '"Verbindliche Beschriftung\\Hohe Verbindlichkeitsstufe","Bezeichnung","S-1-16-12288",""'
    ),
    true
  );
  // Not a longer number that happens to start the same way.
  assert.equal(ParseElevatedGroups('"x","Label","S-1-16-122880",""'), false);
  assert.equal(ParseElevatedGroups(''), false);
  assert.equal(ParseElevatedGroups(null), false);

  const Facts = await ProbeMachine('win32', {}, windows({ 'whoami.exe': GROUPS_ELEVATED }).Run);
  assert.equal(Facts.Elevated, true);
});

test("Windows' sudo counts only when it is on in the mode that runs in the terminal", async () => {
  assert.equal(ParseSudoMode(sudoMode(3)), 3);
  assert.equal(ParseSudoMode(sudoMode(0)), 0);
  assert.equal(ParseSudoMode(''), null);
  assert.equal(ParseSudoMode('    Enabled    REG_SZ    3'), null);
  assert.equal(ParseSudoMode(undefined), null);

  const inline = async (Answers) =>
    (await ProbeMachine('win32', {}, windows(Answers).Run)).SudoInline;
  assert.equal(await inline({ [SUDO_KEY]: sudoMode(3) }), true);
  // Off, in a new window, or with the keyboard cut off: no use to a terminal.
  for (const Mode of [0, 1, 2]) {
    assert.equal(await inline({ [SUDO_KEY]: sudoMode(Mode) }), false, String(Mode));
  }
  // An organisation's policy caps whatever the setting says.
  assert.equal(await inline({ [SUDO_KEY]: sudoMode(3), [SUDO_POLICY_KEY]: sudoMode(1) }), false);
  assert.equal(await inline({ [SUDO_KEY]: sudoMode(3), [SUDO_POLICY_KEY]: sudoMode(3) }), true);
  assert.equal(await inline({ [SUDO_POLICY_KEY]: sudoMode(3) }), false);
});

test('nothing is asked of a machine that is not Windows', async () => {
  for (const Platform of ['darwin', 'linux']) {
    let Asked = 0;
    const Facts = await ProbeMachine(Platform, {}, async () => {
      Asked += 1;
      return LXSS;
    });
    assert.deepEqual(Facts, { Wsl: false, Elevated: false, SudoInline: false });
    assert.equal(Asked, 0);
  }
});
