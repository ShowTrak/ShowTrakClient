const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Elevation/helper-environment.ts: where the administrator
// helper keeps its own files. It runs as another account (root) or with other
// rights (elevated) than the client that started it, and must not write into
// the client's folders: a root-owned log there is one the client can never
// open again. Every call here is given an environment and a home of its own;
// the real ones are never read or changed.

const { PrepareHelperEnvironment } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'helper-environment.js')
);

// A user database that answers with this home, and counts how often it is asked.
function homeOf(Home) {
  const Lookup = () => {
    Lookup.asked += 1;
    return Home;
  };
  Lookup.asked = 0;
  return Lookup;
}

test('on macOS the helper keeps its files in the home of the account it runs as', () => {
  // sudo on macOS leaves HOME naming the user who asked.
  const Env = { HOME: '/Users/op', USER: 'root', PATH: '/usr/bin:/bin' };
  const Folder = PrepareHelperEnvironment('darwin', Env, homeOf('/var/root'));
  assert.equal(Folder, '/var/root/Library/Application Support/ShowTrakClientHelper');
  assert.equal(Env.APPDATA, Folder);
  assert.equal(Env.HOME, '/var/root');
});

test('on Linux the helper keeps its files in the home of the account it runs as', () => {
  const Env = { HOME: '/home/op', PATH: '/usr/bin:/bin' };
  const Folder = PrepareHelperEnvironment('linux', Env, homeOf('/root'));
  assert.equal(Folder, '/root/.local/share/ShowTrakClientHelper');
  assert.equal(Env.APPDATA, Folder);
  assert.equal(Env.HOME, '/root');
});

test('the home comes from the user database, whatever the environment says', () => {
  for (const Platform of ['darwin', 'linux']) {
    for (const Given of [{}, { HOME: '' }, { HOME: '/home/op' }, { HOME: '/tmp/planted' }]) {
      const Env = { ...Given };
      const Lookup = homeOf('/root');
      const Folder = PrepareHelperEnvironment(Platform, Env, Lookup);
      assert.equal(Lookup.asked, 1, JSON.stringify(Given));
      assert.equal(Env.HOME, '/root', JSON.stringify(Given));
      assert.equal(Folder.startsWith('/root/'), true, JSON.stringify(Given));
    }
  }
});

test("on macOS and Linux nothing of the client's folder is kept", () => {
  for (const Platform of ['darwin', 'linux']) {
    // A client started with its data somewhere of its own.
    const Env = { HOME: '/home/op', APPDATA: '/home/op/.config/ShowTrakTest' };
    const Folder = PrepareHelperEnvironment(Platform, Env, homeOf('/root'));
    assert.equal(Env.APPDATA, Folder, Platform);
    assert.equal(Folder.includes('/home/op'), false, Platform);
    assert.equal(Folder.includes('ShowTrakTest'), false, Platform);
  }
});

test("on Windows the helper has its own corner of the client's folder", () => {
  // The same account, elevated: the folder is already its own.
  const Env = { APPDATA: 'C:\\Users\\op\\AppData\\Roaming', USERPROFILE: 'C:\\Users\\op' };
  const Lookup = homeOf('C:\\Users\\someone-else');
  const Folder = PrepareHelperEnvironment('win32', Env, Lookup);
  assert.equal(Folder, 'C:\\Users\\op\\AppData\\Roaming\\ShowTrakClient\\AdministratorHelper');
  assert.equal(Env.APPDATA, Folder);
  assert.equal(Lookup.asked, 0, 'the environment already said where');
  // Windows has no HOME to set.
  assert.equal('HOME' in Env, false);
  assert.equal(Env.USERPROFILE, 'C:\\Users\\op');
});

test('on Windows with no APPDATA set, the folder is worked out from the home', () => {
  for (const Given of [{}, { APPDATA: '' }]) {
    const Env = { ...Given };
    const Folder = PrepareHelperEnvironment('win32', Env, homeOf('C:\\Users\\op'));
    assert.equal(Folder, 'C:\\Users\\op\\AppData\\Roaming\\ShowTrakClient\\AdministratorHelper');
    assert.equal(Env.APPDATA, Folder);
    assert.equal('HOME' in Env, false);
  }
});

test("even as the same account, the helper's folder is not the one the client uses", () => {
  // The app keeps its files under APPDATA, or the usual folder for the system
  // (see src/Modules/AppData). A helper left with the same one would share the
  // client's log and its profile.
  const Cases = [
    ['win32', { APPDATA: 'C:\\Users\\op\\AppData\\Roaming' }, 'C:\\Users\\op'],
    ['darwin', { HOME: '/Users/op' }, '/Users/op'],
    ['linux', { HOME: '/home/op' }, '/home/op'],
  ];
  const ClientFolder = {
    win32: 'C:\\Users\\op\\AppData\\Roaming',
    darwin: '/Users/op/Library/Application Support',
    linux: '/home/op/.local/share',
  };
  for (const [Platform, Given, Home] of Cases) {
    const Env = { ...Given };
    const Folder = PrepareHelperEnvironment(Platform, Env, homeOf(Home));
    assert.notEqual(Folder, ClientFolder[Platform], Platform);
    // Somewhere under it, all the same: nothing new at the top of a home.
    assert.equal(Folder.startsWith(ClientFolder[Platform]), true, Platform);
  }
});

test('nothing else in the environment is changed', () => {
  for (const Platform of ['win32', 'darwin', 'linux']) {
    const Given = {
      PATH: '/usr/bin:/bin',
      LANG: 'en_GB.UTF-8',
      SUDO_USER: 'op',
      SUDO_UID: '501',
      USER: 'root',
      USERPROFILE: 'C:\\Users\\op',
      SHOWTRAK_ELEVATION_TEST: 'something-else',
    };
    const Env = { ...Given };
    PrepareHelperEnvironment(
      Platform,
      Env,
      homeOf(Platform === 'win32' ? 'C:\\Users\\op' : '/root')
    );
    const { APPDATA, HOME, ...Rest } = Env;
    assert.deepEqual(Rest, Given, Platform);
    assert.equal(typeof APPDATA, 'string', Platform);
    assert.equal(HOME, Platform === 'win32' ? undefined : '/root', Platform);
  }
});

test('tried out as the same account, the helper stays inside the folder that run was given', () => {
  // The folder is made up with the host's own separators, as the code makes it.
  const Base = path.join(path.sep, 'tmp', 'showtrak-elevation-test');
  for (const Platform of ['win32', 'darwin', 'linux']) {
    const Env = { SHOWTRAK_ELEVATION_TEST: 'direct', APPDATA: Base, HOME: '/Users/op' };
    const Lookup = homeOf('/var/root');
    const Folder = PrepareHelperEnvironment(Platform, Env, Lookup, true);
    assert.equal(Folder, path.join(Base, 'AdministratorHelper'), Platform);
    assert.equal(Env.APPDATA, Folder, Platform);
    // It is the same account: its home is left alone, and nobody is asked.
    assert.equal(Env.HOME, '/Users/op', Platform);
    assert.equal(Lookup.asked, 0, Platform);
  }
});

test('an installed copy takes no folder from its environment, whatever the switch says', () => {
  // The try-out switch is for the app run from source. Anywhere else, a helper
  // with administrator rights does not keep its files where a variable says.
  for (const FromSource of [undefined, false]) {
    const Env = { SHOWTRAK_ELEVATION_TEST: 'direct', APPDATA: '/tmp/anywhere', HOME: '/home/op' };
    const Folder = PrepareHelperEnvironment('linux', Env, homeOf('/root'), FromSource);
    assert.equal(Folder, '/root/.local/share/ShowTrakClientHelper');
    assert.equal(Env.APPDATA, Folder);
    assert.equal(Env.HOME, '/root');
  }
});

test('with no folder given, a try-out goes where a real helper would', () => {
  for (const Given of [{}, { APPDATA: '' }]) {
    const Env = { SHOWTRAK_ELEVATION_TEST: 'direct', HOME: '/home/op', ...Given };
    const Folder = PrepareHelperEnvironment('linux', Env, homeOf('/root'), true);
    assert.equal(Folder, '/root/.local/share/ShowTrakClientHelper');
    assert.equal(Env.HOME, '/root');
  }
});

test('only the exact word switches the try-out on', () => {
  for (const Value of ['', '1', 'true', 'Direct', 'DIRECT', ' direct', 'direct ', 'sudo']) {
    const Env = { SHOWTRAK_ELEVATION_TEST: Value, APPDATA: '/home/op/.config', HOME: '/home/op' };
    const Folder = PrepareHelperEnvironment('linux', Env, homeOf('/root'));
    assert.equal(Folder, '/root/.local/share/ShowTrakClientHelper', JSON.stringify(Value));
    assert.equal(Env.HOME, '/root', JSON.stringify(Value));
  }
});
