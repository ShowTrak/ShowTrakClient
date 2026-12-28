// A Linux client whose identity comes from its network cards, at starts where not
// all of them are in use: the switch is not on yet, only the Wi-Fi is connected.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const {
  profileManagerPath,
  readProfile,
  seedAdopted,
  tempDir,
} = require('./helpers/profile-identity');

const HwDir = path.join(path.dirname(profileManagerPath), '..', 'HardwareIdentity');
const FP = require(path.join(HwDir, 'fingerprint.js'));
const Probes = require(path.join(HwDir, 'probes.js'));

const CABLE = 'b8e856112233';
const WIFI = 'b8e856445566';
const USB = '00e04c112233';
const OTHER = 'b8e856aabbcc';

/** One start of a machine: the cards in use, and those built in, in use or not. */
function start(root, InUse, BuiltIn, FirmwareId = null) {
  const { Manager } = loadWithMocks(path.join(HwDir, 'index.js'), {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    './probes': {
      GetFirmwareId: async () => ({ Id: FirmwareId, Answered: true }),
      GetVirtualMachineEvidence: () => null,
      GetBuiltInMacs: () => BuiltIn,
    },
    './fingerprint': { ...FP, GetPhysicalMacs: () => [...InUse].sort() },
  });
  return loadWithMocks(profileManagerPath, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../AppData': { Manager: { Initialize() {}, GetProfileDirectory: () => root } },
    '../Broadcast': { Manager: { emit() {} } },
    '../HardwareIdentity': { Manager },
  }).Manager;
}

test('the order in which cards are connected does not make a new machine', async () => {
  const root = tempDir('showtrak-cards-');
  const BuiltIn = [CABLE, WIFI];
  const { UUID } = await start(root, [CABLE, WIFI], BuiltIn).GetProfile();
  assert.equal(UUID, FP.DeriveUUID('mac', `${CABLE}|${WIFI}`), 'a new ID is made as before');
  for (const InUse of [[WIFI], [CABLE], [], [WIFI], [CABLE, WIFI]]) {
    assert.equal((await start(root, InUse, BuiltIn).GetProfile()).UUID, UUID);
  }
  assert.equal(readProfile(root).Identity.Witness, `${CABLE}|${WIFI}`);

  // Nor does a card that was not in use when the ID was made.
  const later = tempDir('showtrak-cards-');
  const Made = await start(later, [WIFI], BuiltIn).GetProfile();
  assert.equal((await start(later, [CABLE], BuiltIn).GetProfile()).UUID, Made.UUID);
});

test('nor for a pinned random identity, or one whose firmware becomes readable', async () => {
  const pinned = tempDir('showtrak-cards-');
  seedAdopted(pinned, 'uuid-random', {
    Source: 'random',
    Witness: null,
    PinnedSource: 'mac',
    PinnedWitness: WIFI,
  });
  assert.equal((await start(pinned, [CABLE], [CABLE, WIFI]).GetProfile()).UUID, 'uuid-random');

  const root = tempDir('showtrak-cards-');
  seedAdopted(root, 'uuid-cards', { Source: 'mac', Witness: CABLE });
  const Firmware = '4c4c4544-0042-3510-8056-b7c04f4e3132';
  const Profile = await start(root, [WIFI], [CABLE, WIFI], Firmware).GetProfile();
  assert.equal(Profile.UUID, 'uuid-cards');
  assert.equal(Profile.Identity.PinnedWitness, Firmware);
});

test('a copied disk still gets an ID of its own', async () => {
  const root = tempDir('showtrak-cards-');
  seedAdopted(root, 'uuid-source', { Source: 'mac', Witness: `${CABLE}|${WIFI}` });
  const Profile = await start(root, [OTHER], [OTHER, 'b8e856ddeeff']).GetProfile();
  assert.equal(Profile.UUID, FP.DeriveUUID('mac', OTHER));
});

test('a USB adapter that is unplugged is forgotten, so it cannot vouch for a copy', async () => {
  const root = tempDir('showtrak-cards-');
  seedAdopted(root, 'uuid-source', { Source: 'mac', Witness: `${USB}|${CABLE}` });
  await start(root, [CABLE], [CABLE, WIFI]).GetProfile();
  assert.equal(readProfile(root).Identity.Witness, CABLE);
});

test('built-in cards are read from sysfs, without adapters that move between machines', (t) => {
  if (process.platform === 'win32') return t.skip('needs symbolic links');
  const root = tempDir('showtrak-sysfs-');
  const net = path.join(root, 'net');
  const card = (Name, Device, Address, { Removable, WifiAddress } = {}) => {
    fs.mkdirSync(path.join(net, Name), { recursive: true });
    fs.writeFileSync(path.join(net, Name, 'address'), `${Address}\n`);
    if (WifiAddress) {
      fs.mkdirSync(path.join(net, Name, 'phy80211'));
      fs.writeFileSync(path.join(net, Name, 'phy80211', 'macaddress'), `${WifiAddress}\n`);
    }
    if (!Device) return;
    const Target = path.join(root, 'devices', Device);
    fs.mkdirSync(Target, { recursive: true });
    if (Removable) fs.writeFileSync(path.join(Target, 'removable'), `${Removable}\n`);
    fs.symlinkSync(Target, path.join(net, Name, 'device'));
  };
  card('enp3s0', 'pci0000:00/0000:03:00.0', 'b8:e8:56:11:22:33', { Removable: 'fixed' });
  card('wlp2s0', 'pci0000:00/0000:02:00.0', '5e:11:22:33:44:55', {
    WifiAddress: 'b8:e8:56:44:55:66',
  });
  card('enx00e04c112233', 'pci0000:00/0000:00:14.0/usb2/2-1/2-1:1.0', '00:e0:4c:11:22:33');
  card('enp9s0', 'pci0000:00/0000:09:00.0', '00:50:b6:11:22:33', { Removable: 'removable' });
  card('docker0', null, '02:42:11:22:33:44');
  card('lo', null, '00:00:00:00:00:00');

  assert.deepEqual(Probes.GetBuiltInMacs('linux', net).sort(), ['5e1122334455', CABLE, WIFI]);
  assert.deepEqual(Probes.GetBuiltInMacs('linux', path.join(root, 'nothing')), []);
  assert.deepEqual(Probes.GetBuiltInMacs('win32', net), []);
});
