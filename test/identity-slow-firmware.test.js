// Starts of a slow Windows machine, with the real identity, profile and start-up modules.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const {
  profileManagerPath,
  readProfile,
  seedAdopted,
  seedProfile,
  tempDir,
} = require('./helpers/profile-identity');
const Dir = path.dirname(profileManagerPath);
const HwDir = path.join(Dir, '..', 'HardwareIdentity');
const FP = require(path.join(HwDir, 'fingerprint.js'));
const ID = '4c4c4544-0042-3510-8056-b7c04f4e3132';
const FW = FP.DeriveUUID('firmware', ID),
  MAC = FP.DeriveUUID('mac', FP.MacWitness(['b8e856112233']));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Fast: whether the 5 s look is answered. Slow: when the 60 s question is (ms), and with what.
function start(root, { Fast = false, SlowMs = 150, SlowId = ID, Macs = ['b8e856112233'] } = {}) {
  const asked = [];
  const HW = loadWithMocks(path.join(HwDir, 'index.js'), {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    './probes': {
      GetFirmwareId: async (ms) => {
        asked.push(ms);
        if (ms <= 5000) {
          await wait(20);
          return Fast ? { Id: ID, Answered: true } : { Id: null, Answered: false };
        }
        await wait(SlowMs);
        return { Id: SlowId, Answered: true };
      },
      GetVirtualMachineEvidence: () => null,
    },
    './fingerprint': { ...FP, GetPhysicalMacs: () => Macs },
  }).Manager;
  const P = loadWithMocks(profileManagerPath, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../AppData': { Manager: { Initialize() {}, GetProfileDirectory: () => root } },
    '../Broadcast': { Manager: { emit() {} } },
    '../HardwareIdentity': { Manager: HW },
  }).Manager;
  const seen = [];
  const L = loadWithMocks(path.join(Dir, '..', '..', 'main', 'service-lifecycle.js'), {
    '../Modules/Logger': { CreateLogger: () => createSilentLogger() },
    '../Modules/AdoptionClient': {
      Manager: { Init: async (u) => seen.push(['adopt', u]), Terminate: async () => {} },
    },
    '../Modules/Bonjour': { Manager: { Stop: async () => {} } },
    '../Modules/MainClient': {
      Manager: {
        Init: async (u) => {
          await P.GetProfile();
          seen.push(['connect', u]);
        },
        Terminate: async () => {},
      },
    },
    '../Modules/ProfileManager': { Manager: P },
    './discovery': { discoverSingleServer: async () => ({ IP: '10.0.0.1', Port: 3000 }) },
    './recovery-status': { sendRecoveryStatus() {} },
  });
  const T = Date.now();
  const boot = L.Main();
  const settle = L.settleIdentity();
  return { P, HW, seen, asked, boot, settle, T, done: () => Promise.all([boot, settle]) };
}

test('first start slow, then adopted, then a fast start: one ID throughout', async () => {
  const root = tempDir('st-vid-');
  const A = start(root);
  await A.done();
  assert.equal(readProfile(root).UUID, FW);
  assert.deepEqual(A.seen, [['adopt', FW]]);
  await A.P.Adopt('10.0.0.1', 3000);
  for (const Fast of [true, false, true]) {
    const B = start(root, { Fast });
    await B.done();
    assert.equal(readProfile(root).UUID, FW);
    assert.deepEqual(B.seen, [['connect', FW]]);
  }
});

test('adopted under the card ID while the firmware is still being asked: the ID the server took is kept', async () => {
  const root = tempDir('st-vid-');
  const Witness = FP.MacWitness(['b8e856112233']);
  seedProfile(root, {
    UUID: MAC,
    Adopted: false,
    Identity: { Version: 1, ResolvedAt: 1, Source: 'mac', Witness },
  });
  const A = start(root, { SlowMs: 300 });
  await A.boot;
  assert.deepEqual(A.seen, [['adopt', MAC]]);
  await A.P.Adopt('10.0.0.1', 3000);
  await A.settle;
  const Now = readProfile(root);
  assert.equal(Now.UUID, MAC);
  assert.equal(Now.Adopted, true);
  assert.equal(Now.Identity.PinnedSource, 'firmware');
  const B = start(root, { Fast: true });
  await B.done();
  assert.equal(readProfile(root).UUID, MAC);
  assert.deepEqual(B.seen, [['connect', MAC]]);
});

test('a copied disk on a slow machine still gets its own ID, and the service starts again under it', async () => {
  const root = tempDir('st-vid-');
  seedAdopted(root, 'uuid-original', { Source: 'firmware', Witness: 'another-machine' });
  const A = start(root);
  await A.done();
  assert.equal(readProfile(root).UUID, FW);
  assert.deepEqual(A.seen.map((x) => x[1]).at(-1), FW);
});

test('a silent firmware changes nothing, and does not hold the connection', async () => {
  const root = tempDir('st-vid-');
  seedAdopted(root, FW, { Source: 'firmware', Witness: ID });
  const A = start(root, { SlowMs: 1500, SlowId: null });
  await A.boot;
  assert.ok(Date.now() - A.T < 700);
  assert.deepEqual(A.seen, [['connect', FW]]);
  await A.settle;
  assert.equal(readProfile(root).UUID, FW);
  assert.deepEqual(A.seen, [['connect', FW]]);
});
