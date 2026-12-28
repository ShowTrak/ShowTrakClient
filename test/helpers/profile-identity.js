// What the profile tests share: a ProfileManager on a scratch folder, on a
// machine whose hardware is scripted.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { loadWithMocks, createSilentLogger } = require('../test-helpers');

const profileManagerPath = path.join(
  __dirname,
  '..',
  '..',
  'dist',
  'Modules',
  'ProfileManager',
  'index.js'
);

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Load ProfileManager with a stubbed hardware resolver representing the machine
// the client is currently booting on.
// `later` is what it turns out to be when the firmware is given more time, for
// a machine too slow to answer at first; `nics` are its network cards.
function loadProfileManager(
  profileRoot,
  identity,
  { later = identity, nics = '', whileWaiting = () => {}, broadcast = () => {} } = {}
) {
  // As the real one: once it has been given its time, that is the answer.
  let settled = null;
  const settle = async () => {
    if (later !== identity) await whileWaiting();
    return later;
  };
  return loadWithMocks(profileManagerPath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../AppData': {
      Manager: { Initialize: () => {}, GetProfileDirectory: () => profileRoot },
    },
    '../Broadcast': { Manager: { emit: broadcast } },
    '../HardwareIdentity': {
      Manager: {
        Resolve: async ({ ForNewIdentity = false } = {}) => {
          if (ForNewIdentity) settled ??= settle();
          return settled ?? identity;
        },
        NicWitness: () => nics,
        // As on Windows and macOS, and on Linux with every card in use.
        WithCardsNotInUse: (_Remembered, Live) => Live,
      },
    },
  });
}

function seedProfile(profileRoot, profile) {
  fs.writeFileSync(path.join(profileRoot, 'Profile.json'), JSON.stringify(profile, null, 2));
}

function readProfile(profileRoot) {
  return JSON.parse(fs.readFileSync(path.join(profileRoot, 'Profile.json'), 'utf-8'));
}

const SOURCE_MACHINE = {
  UUID: 'uuid-source',
  Source: 'firmware',
  Witness: 'firmware-source',
};

function seedAdopted(profileRoot, UUID, Identity) {
  seedProfile(profileRoot, {
    UUID,
    Adopted: true,
    Identity: { Version: 1, ResolvedAt: 1, ...Identity },
    Server: { IP: '10.0.0.1', Port: 9000 },
  });
}

module.exports = {
  SOURCE_MACHINE,
  loadProfileManager,
  profileManagerPath,
  readProfile,
  seedAdopted,
  seedProfile,
  tempDir,
};
