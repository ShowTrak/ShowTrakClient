const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Terminal/machine.ts: what a Live Terminal has to ask the
// machine about, and how the answers are read.

const { ParseWslQuery, ProbeMachine } = require(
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

test('Windows is asked for its WSL distributions through reg.exe', async () => {
  const Calls = [];
  const Facts = await ProbeMachine('win32', { SystemRoot: 'D:\\Win' }, async (File, Args) => {
    Calls.push([File, Args]);
    return LXSS;
  });
  assert.deepEqual(Facts, { Wsl: true });
  assert.deepEqual(Calls, [
    [
      'D:\\Win\\System32\\reg.exe',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss',
        '/s',
        '/v',
        'DistributionName',
      ],
    ],
  ]);
});

test('a machine without WSL, or one that cannot be asked, has none', async () => {
  // reg.exe exits with an error when the key does not exist.
  const Missing = await ProbeMachine('win32', {}, async () => {
    throw new Error('ERROR: The system was unable to find the specified registry key or value.');
  });
  assert.deepEqual(Missing, { Wsl: false });
  const Empty = await ProbeMachine('win32', {}, async () => '');
  assert.deepEqual(Empty, { Wsl: false });
});

test('nothing is asked of a machine that is not Windows', async () => {
  for (const Platform of ['darwin', 'linux']) {
    let Asked = 0;
    const Facts = await ProbeMachine(Platform, {}, async () => {
      Asked += 1;
      return LXSS;
    });
    assert.deepEqual(Facts, { Wsl: false });
    assert.equal(Asked, 0);
  }
});
