// An adopted client whose firmware does not answer connects at once: settling the
// identity in the background must not hold the start.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const { profileManagerPath, seedAdopted, tempDir } = require('./helpers/profile-identity');

test('an adopted client connects without waiting for a silent firmware', async () => {
  const dir = path.dirname(profileManagerPath);
  const fingerprintPath = path.join(dir, '..', 'HardwareIdentity', 'fingerprint.js');
  const root = tempDir('st-review-settle-');
  seedAdopted(root, 'uuid-adopted', { Source: 'firmware', Witness: 'firmware-x' });
  const asked = [];
  let release;
  const { Manager: HW } = loadWithMocks(path.join(path.dirname(fingerprintPath), 'index.js'), {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    './probes': {
      GetFirmwareId: (timeout) => {
        asked.push(timeout);
        // The 5 s look gets no answer; the long one stays outstanding (WMI hung).
        if (timeout <= 5000)
          return new Promise((r) => setTimeout(r, 20, { Id: null, Answered: false }));
        return new Promise((r) => {
          release = () => r({ Id: null, Answered: true });
        });
      },
      GetVirtualMachineEvidence: () => null,
    },
    './fingerprint': { ...require(fingerprintPath), GetPhysicalMacs: () => ['b8e856112233'] },
  });
  const { Manager: Profiles } = loadWithMocks(profileManagerPath, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../AppData': { Manager: { Initialize() {}, GetProfileDirectory: () => root } },
    '../Broadcast': { Manager: { emit() {} } },
    '../HardwareIdentity': { Manager: HW },
  });
  const inits = [];
  const lifecycle = loadWithMocks(path.join(dir, '..', '..', 'main', 'service-lifecycle.js'), {
    '../Modules/Logger': { CreateLogger: () => createSilentLogger() },
    '../Modules/AdoptionClient': { Manager: { Init: async () => {}, Terminate: async () => {} } },
    '../Modules/Bonjour': { Manager: { Stop: async () => {} } },
    '../Modules/MainClient': {
      Manager: { Init: async (...a) => inits.push(a), Terminate: async () => {} },
    },
    '../Modules/ProfileManager': { Manager: Profiles },
    './discovery': { discoverSingleServer: async () => null },
    './recovery-status': { sendRecoveryStatus: () => {} },
  });
  // As main.ts does: Main(); void settleIdentity();
  const boot = lifecycle.Main();
  const settle = lifecycle.settleIdentity();
  await new Promise((r) => setTimeout(r, 500));
  const connectedEarly = inits.length;
  release?.();
  await Promise.all([boot, settle]);
  assert.deepEqual(asked.length >= 2, true, `asked ${asked}`);
  assert.equal(
    connectedEarly,
    1,
    `connected ${connectedEarly} times while the firmware was silent; asked ${asked}`
  );
});
