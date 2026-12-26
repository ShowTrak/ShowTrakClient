// Behavioural tests for the clone/re-image guarantees.
//
// The requirement these encode:
//   - two machines cloned from one Clonezilla image must NOT share a UUID
//   - re-imaging a machine must give it back the SAME UUID
//   - routine hardware churn (docks, USB NICs) must NOT change the UUID

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

const profileManagerPath = path.join(
  __dirname,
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
function loadProfileManager(profileRoot, identity, { later = identity, nics = '' } = {}) {
  return loadWithMocks(profileManagerPath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../AppData': {
      Manager: { Initialize: () => {}, GetProfileDirectory: () => profileRoot },
    },
    '../Broadcast': { Manager: { emit: () => {} } },
    '../HardwareIdentity': {
      Manager: {
        Resolve: async ({ ForNewIdentity = false } = {}) => (ForNewIdentity ? later : identity),
        NicWitness: () => nics,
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

test('cloned disk does not inherit the source machine identity', async () => {
  const profileRoot = tempDir('showtrak-clone-');
  // The image carries the SOURCE machine's profile verbatim.
  seedProfile(profileRoot, {
    UUID: 'uuid-source',
    Adopted: true,
    Identity: { Version: 1, Source: 'firmware', Witness: 'firmware-source', ResolvedAt: 1 },
    Server: { IP: '10.0.0.1', Port: 9000 },
  });

  // ...but it is booting on DIFFERENT hardware.
  const { Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-clone',
    Source: 'firmware',
    Witness: 'firmware-clone',
  });

  const profile = await Manager.GetProfile();

  assert.equal(profile.UUID, 'uuid-clone');
  assert.notEqual(profile.UUID, 'uuid-source');
  assert.equal(profile.Identity.Witness, 'firmware-clone');
  assert.equal(readProfile(profileRoot).UUID, 'uuid-clone', 'must persist, not just return');
});

test('re-imaging the same machine restores the same UUID', async () => {
  const profileRoot = tempDir('showtrak-reimage-');
  // A freshly imaged machine has no profile at all.
  const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE);

  const profile = await Manager.GetProfile();

  // The UUID comes from firmware, so it is the same one this machine had before
  // the wipe -- the server still recognises it.
  assert.equal(profile.UUID, 'uuid-source');
  assert.equal(profile.Identity.Source, 'firmware');
});

test('unchanged firmware keeps the cached UUID and does not rewrite the profile', async () => {
  const profileRoot = tempDir('showtrak-stable-');
  seedProfile(profileRoot, {
    UUID: 'uuid-source',
    Adopted: true,
    Identity: { Version: 1, Source: 'firmware', Witness: 'firmware-source', ResolvedAt: 1 },
  });

  const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE);
  const profile = await Manager.GetProfile();

  assert.equal(profile.UUID, 'uuid-source');
  assert.equal(profile.Adopted, true, 'a stable machine must stay adopted');
  assert.equal(
    readProfile(profileRoot).Identity.ResolvedAt,
    1,
    'should not rewrite when unchanged'
  );
});

test('legacy profile migrates to the hardware UUID and keeps adoption for the server to reject', async () => {
  const profileRoot = tempDir('showtrak-legacy-');
  seedProfile(profileRoot, {
    UUID: 'random-v4-from-old-build',
    Adopted: true,
    Server: { IP: '10.0.0.1', Port: 9000, ServerIdentity: 'server-a' },
  });

  const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE);
  const profile = await Manager.GetProfile();

  assert.equal(profile.UUID, 'uuid-source');
  assert.equal(profile.Identity.Source, 'firmware');
  // Adoption is deliberately left intact: the server replies Unadopt and the
  // existing recovery flow drops the client into the pending-adoption list.
  assert.equal(profile.Adopted, true);
  assert.equal(profile.Server.ServerIdentity, 'server-a');
});

test('adding a dock or USB NIC keeps the UUID stable and refreshes the witness', async () => {
  const profileRoot = tempDir('showtrak-dock-');
  seedProfile(profileRoot, {
    UUID: 'uuid-mac-derived',
    Adopted: true,
    Identity: { Version: 1, Source: 'mac', Witness: 'aaaaaaaaaaaa|bbbbbbbbbbbb', ResolvedAt: 1 },
  });

  // A dock added a third NIC; the original two are still present.
  const { Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-would-be-different',
    Source: 'mac',
    Witness: 'aaaaaaaaaaaa|bbbbbbbbbbbb|cccccccccccc',
  });

  const profile = await Manager.GetProfile();

  assert.equal(profile.UUID, 'uuid-mac-derived', 'a dock must not re-identify the machine');
  assert.equal(profile.Adopted, true);
  assert.equal(profile.Identity.Witness, 'aaaaaaaaaaaa|bbbbbbbbbbbb|cccccccccccc');
});

test('disabling one NIC still keeps the UUID stable while any NIC overlaps', async () => {
  const profileRoot = tempDir('showtrak-nic-off-');
  seedProfile(profileRoot, {
    UUID: 'uuid-mac-derived',
    Adopted: true,
    Identity: { Version: 1, Source: 'mac', Witness: 'aaaaaaaaaaaa|bbbbbbbbbbbb', ResolvedAt: 1 },
  });

  const { Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-would-be-different',
    Source: 'mac',
    Witness: 'aaaaaaaaaaaa',
  });

  const profile = await Manager.GetProfile();
  assert.equal(profile.UUID, 'uuid-mac-derived');
});

test('a MAC-derived clone shares no NIC and therefore re-derives', async () => {
  const profileRoot = tempDir('showtrak-mac-clone-');
  seedProfile(profileRoot, {
    UUID: 'uuid-source',
    Adopted: true,
    Identity: { Version: 1, Source: 'mac', Witness: 'aaaaaaaaaaaa|bbbbbbbbbbbb', ResolvedAt: 1 },
  });

  const { Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-clone',
    Source: 'mac',
    Witness: 'dddddddddddd|eeeeeeeeeeee',
  });

  const profile = await Manager.GetProfile();
  assert.equal(profile.UUID, 'uuid-clone');
});

test('a client no server has adopted yet moves from MAC to firmware once', async () => {
  const profileRoot = tempDir('showtrak-upgrade-');
  seedProfile(profileRoot, {
    UUID: 'uuid-mac-derived',
    Adopted: false,
    Identity: { Version: 1, Source: 'mac', Witness: 'aaaaaaaaaaaa', ResolvedAt: 1 },
  });

  const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE, { nics: 'aaaaaaaaaaaa' });
  const profile = await Manager.GetProfile();

  assert.equal(profile.UUID, 'uuid-source');
  assert.equal(profile.Identity.Source, 'firmware');
});

test('a failed probe never destroys an established identity', async () => {
  const profileRoot = tempDir('showtrak-probe-fail-');
  seedProfile(profileRoot, {
    UUID: 'uuid-source',
    Adopted: true,
    Identity: { Version: 1, Source: 'firmware', Witness: 'firmware-source', ResolvedAt: 1 },
  });

  // Probe wedged/failed this boot -> resolver returned a random identity.
  const { Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-random-garbage',
    Source: 'random',
    Witness: null,
  });

  const profile = await Manager.GetProfile();

  assert.equal(profile.UUID, 'uuid-source', 'a transient probe failure must not re-identify');
  assert.equal(profile.Adopted, true);
});

test('firmware becoming unreadable keeps the cached UUID rather than dropping to MAC', async () => {
  const profileRoot = tempDir('showtrak-fw-lost-');
  seedProfile(profileRoot, {
    UUID: 'uuid-source',
    Adopted: true,
    Identity: { Version: 1, Source: 'firmware', Witness: 'firmware-source', ResolvedAt: 1 },
  });

  const { Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-mac-derived',
    Source: 'mac',
    Witness: 'aaaaaaaaaaaa',
  });

  const profile = await Manager.GetProfile();
  assert.equal(profile.UUID, 'uuid-source');
});

test('Identity survives Adopt, UpdateServerEndpoint and ResetAdoption', async () => {
  const profileRoot = tempDir('showtrak-identity-persist-');
  const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE);

  await Manager.GetProfile();

  await Manager.Adopt('127.0.0.1', 9000, { ServerIdentity: 'server-a' });
  assert.equal(readProfile(profileRoot).Identity.Witness, 'firmware-source');

  await Manager.UpdateServerEndpoint('127.0.0.2', 9000);
  assert.equal(readProfile(profileRoot).Identity.Witness, 'firmware-source');

  await Manager.ResetAdoption();
  const afterReset = readProfile(profileRoot);
  assert.equal(afterReset.Identity.Witness, 'firmware-source');
  assert.equal(afterReset.UUID, 'uuid-source');
});

test('factory reset returns the machine to its own hardware identity', async () => {
  const profileRoot = tempDir('showtrak-factory-');
  const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE);

  await Manager.GetProfile();
  await Manager.Adopt('127.0.0.1', 9000, {});

  // A reset must not orphan the client on the server by minting a new UUID.
  await Manager.ResetProfileToFactoryDefaults();
  const profile = await Manager.GetProfile();

  assert.equal(profile.UUID, 'uuid-source');
  assert.equal(profile.Adopted, false);
});

test('a corrupt Profile.json self-heals back to the same hardware UUID', async () => {
  const profileRoot = tempDir('showtrak-corrupt-');
  fs.writeFileSync(path.join(profileRoot, 'Profile.json'), '{"UUID": "uuid-sou');

  const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE);
  const profile = await Manager.GetProfile();

  // Previously this threw out of GetProfile and took the app down. Now it
  // recovers, and because the UUID is hardware-derived it recovers to the SAME
  // identity rather than orphaning the client.
  assert.equal(profile.UUID, 'uuid-source');
  assert.equal(profile.Identity.Source, 'firmware');
});

test('a Profile.json that parses to the wrong shape self-heals the same way', async () => {
  // Valid JSON that is not a usable profile never reaches the parse-error path
  // above, so each of these has to fail the UUID check on its own and be reset
  // to this machine's hardware identity.
  for (const Contents of [
    'null',
    '0',
    '"uuid-source"',
    'true',
    '[]',
    '[{"UUID": "uuid-source"}]',
    '{}',
    '{"UUID": ""}',
    '{"UUID": 42}',
  ]) {
    const profileRoot = tempDir('showtrak-wrong-shape-');
    fs.writeFileSync(path.join(profileRoot, 'Profile.json'), Contents);

    const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE);
    const profile = await Manager.GetProfile();

    assert.equal(profile.UUID, 'uuid-source', Contents);
    assert.equal(profile.Adopted, false, Contents);
    assert.equal(profile.Identity.Source, 'firmware', Contents);
    assert.equal(readProfile(profileRoot).UUID, 'uuid-source', `${Contents}: must persist`);
  }
});

test('profile writes are atomic and leave no temp file behind', async () => {
  const profileRoot = tempDir('showtrak-atomic-');
  const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE);

  await Manager.GetProfile();
  await Manager.Adopt('127.0.0.1', 9000, {});

  assert.equal(fs.existsSync(path.join(profileRoot, 'Profile.json.tmp')), false);
  assert.equal(readProfile(profileRoot).UUID, 'uuid-source');
});

test('a profile write is flushed to the disk before it replaces Profile.json', async () => {
  const profileRoot = tempDir('showtrak-fsync-');
  const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE);
  await Manager.GetProfile();

  // Watch the write the way a power cut would see it: the temp file has to be
  // fsynced before it is renamed over Profile.json, or the rename can reach the
  // disk first and leave an empty profile behind.
  const Steps = [];
  const Opened = new Map();
  const { openSync, fsyncSync, renameSync } = fs;
  fs.openSync = (File, ...Rest) => {
    const Fd = openSync(File, ...Rest);
    Opened.set(Fd, path.basename(String(File)));
    return Fd;
  };
  fs.fsyncSync = (Fd) => {
    Steps.push(`fsync ${Opened.get(Fd)}`);
    return fsyncSync(Fd);
  };
  fs.renameSync = (From, To) => {
    Steps.push(`rename ${path.basename(String(From))} -> ${path.basename(String(To))}`);
    return renameSync(From, To);
  };
  try {
    await Manager.Adopt('127.0.0.1', 9000, {});
  } finally {
    Object.assign(fs, { openSync, fsyncSync, renameSync });
  }

  const Rename = Steps.indexOf('rename Profile.json.tmp -> Profile.json');
  assert.ok(Rename > 0, Steps.join(', '));
  assert.equal(Steps[Rename - 1], 'fsync Profile.json.tmp');
  assert.equal(readProfile(profileRoot).Adopted, true);
});

// ---------------------------------------------------------------------------
// Virtual machines ('vmmac') and pinned random identities
// ---------------------------------------------------------------------------

function seedAdopted(profileRoot, UUID, Identity) {
  seedProfile(profileRoot, {
    UUID,
    Adopted: true,
    Identity: { Version: 1, ResolvedAt: 1, ...Identity },
    Server: { IP: '10.0.0.1', Port: 9000 },
  });
}

test('a VM keeps its UUID while one of its NICs is unchanged', async () => {
  const profileRoot = tempDir('showtrak-vm-stable-');
  seedAdopted(profileRoot, 'uuid-vm', { Source: 'vmmac', Witness: '525400000001' });

  // A second NIC was added to the VM.
  const { Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-vm-two-nics',
    Source: 'vmmac',
    Witness: '525400000001|525400000002',
  });
  const profile = await Manager.GetProfile();

  assert.equal(profile.UUID, 'uuid-vm');
  assert.equal(profile.Adopted, true);
  assert.equal(readProfile(profileRoot).Identity.Witness, '525400000001|525400000002');
});

test('a cloned VM (new NIC addresses) gets its own UUID', async () => {
  const profileRoot = tempDir('showtrak-vm-clone-');
  seedAdopted(profileRoot, 'uuid-vm', { Source: 'vmmac', Witness: '525400000001' });

  const { Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-vm-clone',
    Source: 'vmmac',
    Witness: '525400000099',
  });
  const profile = await Manager.GetProfile();

  assert.equal(profile.UUID, 'uuid-vm-clone');
  assert.equal(readProfile(profileRoot).UUID, 'uuid-vm-clone');
});

test('a VM identity is kept when firmware becomes readable (no forced re-adopt)', async () => {
  const profileRoot = tempDir('showtrak-vm-firmware-');
  seedAdopted(profileRoot, 'uuid-vm', { Source: 'vmmac', Witness: '525400000001' });

  const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE, { nics: '525400000001' });
  const profile = await Manager.GetProfile();

  assert.equal(profile.UUID, 'uuid-vm');
  assert.equal(readProfile(profileRoot).UUID, 'uuid-vm');
  assert.equal(readProfile(profileRoot).Identity.Source, 'vmmac');
});

test('existing physical identities are never moved to the VM tier', async () => {
  for (const Source of ['firmware', 'mac']) {
    const profileRoot = tempDir(`showtrak-no-vm-${Source}-`);
    seedAdopted(profileRoot, `uuid-${Source}`, { Source, Witness: 'b8e856112233' });

    // Physical evidence vanished this boot and only a VM NIC is visible.
    const { Manager } = loadProfileManager(profileRoot, {
      UUID: 'uuid-vm',
      Source: 'vmmac',
      Witness: '525400000001',
    });
    const profile = await Manager.GetProfile();

    assert.equal(profile.UUID, `uuid-${Source}`);
    assert.equal(readProfile(profileRoot).Identity.Source, Source);
    assert.equal(readProfile(profileRoot).Identity.ResolvedAt, 1, 'must not rewrite');
  }
});

test('a random identity keeps its UUID and is pinned to the first evidence seen', async () => {
  for (const live of [
    { UUID: 'uuid-live-mac', Source: 'mac', Witness: 'b8e856112233' },
    { UUID: 'uuid-live-vm', Source: 'vmmac', Witness: '525400000001' },
    { UUID: 'uuid-live-fw', Source: 'firmware', Witness: 'firmware-source' },
  ]) {
    const profileRoot = tempDir('showtrak-pin-');
    seedAdopted(profileRoot, 'uuid-random', { Source: 'random', Witness: null });

    const { Manager } = loadProfileManager(profileRoot, live);
    const profile = await Manager.GetProfile();

    assert.equal(profile.UUID, 'uuid-random', `${live.Source}: UUID must not change`);
    assert.equal(profile.Adopted, true);
    const stored = readProfile(profileRoot);
    assert.equal(stored.UUID, 'uuid-random');
    assert.equal(stored.Identity.Source, 'random', 'Source stays random for older Clients');
    assert.equal(stored.Identity.Witness, null);
    assert.equal(stored.Identity.PinnedSource, live.Source);
    assert.equal(stored.Identity.PinnedWitness, live.Witness);
  }
});

test('a pinned random identity survives reboots and NIC churn on the same machine', async () => {
  const profileRoot = tempDir('showtrak-pin-stable-');
  seedAdopted(profileRoot, 'uuid-random', {
    Source: 'random',
    Witness: null,
    PinnedSource: 'vmmac',
    PinnedWitness: '525400000001',
  });

  // Same evidence: nothing is written.
  let { Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-live',
    Source: 'vmmac',
    Witness: '525400000001',
  });
  assert.equal((await Manager.GetProfile()).UUID, 'uuid-random');
  assert.equal(readProfile(profileRoot).Identity.ResolvedAt, 1);

  // A NIC added: overlap, so the UUID stays and the pin is refreshed.
  ({ Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-live',
    Source: 'vmmac',
    Witness: '525400000001|525400000002',
  }));
  assert.equal((await Manager.GetProfile()).UUID, 'uuid-random');
  assert.equal(readProfile(profileRoot).Identity.PinnedWitness, '525400000001|525400000002');

  // A probe hiccup (random this boot) or a different kind of evidence: kept.
  for (const live of [
    { UUID: 'uuid-other', Source: 'random', Witness: null },
    { UUID: 'uuid-other', Source: 'firmware', Witness: 'firmware-x' },
  ]) {
    ({ Manager } = loadProfileManager(profileRoot, live));
    assert.equal((await Manager.GetProfile()).UUID, 'uuid-random');
  }
});

test('a clone of a pinned random identity gets its own UUID', async () => {
  for (const [pin, live] of [
    [
      { PinnedSource: 'vmmac', PinnedWitness: '525400000001' },
      { UUID: 'uuid-clone', Source: 'vmmac', Witness: '525400000099' },
    ],
    [
      { PinnedSource: 'firmware', PinnedWitness: 'firmware-source' },
      { UUID: 'uuid-clone', Source: 'firmware', Witness: 'firmware-clone' },
    ],
  ]) {
    const profileRoot = tempDir('showtrak-pin-clone-');
    seedAdopted(profileRoot, 'uuid-random', { Source: 'random', Witness: null, ...pin });

    const { Manager } = loadProfileManager(profileRoot, live);
    const profile = await Manager.GetProfile();

    assert.equal(profile.UUID, 'uuid-clone');
    const stored = readProfile(profileRoot);
    assert.equal(stored.Identity.Source, live.Source);
    assert.equal(stored.Identity.PinnedSource, undefined);
  }
});

test('a random identity with no evidence this boot is left completely alone', async () => {
  const profileRoot = tempDir('showtrak-random-alone-');
  seedAdopted(profileRoot, 'uuid-random', { Source: 'random', Witness: null });

  const { Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-other-random',
    Source: 'random',
    Witness: null,
  });
  assert.equal((await Manager.GetProfile()).UUID, 'uuid-random');
  assert.deepEqual(readProfile(profileRoot).Identity, {
    Version: 1,
    ResolvedAt: 1,
    Source: 'random',
    Witness: null,
  });
});

// ---------------------------------------------------------------------------
// A machine whose firmware is slow to answer
// ---------------------------------------------------------------------------

const NIC = 'b8e856112233';
const FROM_NICS = { UUID: 'uuid-nics', Source: 'mac', Witness: NIC };

test('a slow machine gets its firmware identity at the first start and keeps it', async () => {
  // The real resolver, on a machine whose firmware needs 20 seconds the first
  // time and a moment after that: a fresh Windows install.
  const fingerprintPath = path.join(
    path.dirname(profileManagerPath),
    '..',
    'HardwareIdentity',
    'fingerprint.js'
  );
  const profileRoot = tempDir('showtrak-slow-first-start-');
  const Start = (NeedsMs) => {
    const { Manager: HardwareIdentity } = loadWithMocks(
      path.join(path.dirname(fingerprintPath), 'index.js'),
      {
        '../Logger': { CreateLogger: () => createSilentLogger() },
        './probes': {
          GetFirmwareId: async (timeout) =>
            timeout >= NeedsMs
              ? { Id: '4C4C4544-0037-5710-8036-B7C04F564432', Answered: true }
              : { Id: null, Answered: false },
          GetVirtualMachineEvidence: () => null,
        },
        './fingerprint': { ...require(fingerprintPath), GetPhysicalMacs: () => [NIC] },
      }
    );
    return loadWithMocks(profileManagerPath, {
      '../Logger': { CreateLogger: () => createSilentLogger() },
      '../AppData': { Manager: { Initialize() {}, GetProfileDirectory: () => profileRoot } },
      '../Broadcast': { Manager: { emit() {} } },
      '../HardwareIdentity': { Manager: HardwareIdentity },
    }).Manager;
  };

  const First = Start(20_000);
  const { UUID } = await First.GetProfile();
  await First.Adopt('10.0.0.5', 3000, {});
  assert.equal(readProfile(profileRoot).Identity.Source, 'firmware');

  for (const NeedsMs of [100, 20_000, 100]) {
    const Profile = await Start(NeedsMs).GetProfile();
    assert.equal(Profile.UUID, UUID);
    assert.equal(Profile.Adopted, true);
  }
});

test('every way of making a profile gives the firmware its time', async () => {
  const Slow = { later: SOURCE_MACHINE, nics: NIC };

  // No profile at all, one that cannot be read, and one from before hardware
  // identities.
  for (const Contents of [null, '{"UUID": "uuid-sou', '{"UUID": "uuid-legacy", "Adopted": true}']) {
    const profileRoot = tempDir('showtrak-slow-new-');
    if (Contents) fs.writeFileSync(path.join(profileRoot, 'Profile.json'), Contents);
    const { Manager } = loadProfileManager(profileRoot, FROM_NICS, Slow);
    assert.equal((await Manager.GetProfile()).UUID, 'uuid-source', String(Contents));
    assert.equal(readProfile(profileRoot).Identity.Source, 'firmware', String(Contents));
  }

  // A factory reset in a run whose own look at the firmware got no answer.
  const profileRoot = tempDir('showtrak-slow-reset-');
  seedAdopted(profileRoot, 'uuid-source', { Source: 'firmware', Witness: 'firmware-source' });
  const { Manager } = loadProfileManager(profileRoot, FROM_NICS, Slow);
  assert.equal((await Manager.GetProfile()).UUID, 'uuid-source');
  await Manager.ResetProfileToFactoryDefaults();
  assert.equal(readProfile(profileRoot).UUID, 'uuid-source');
});

test('an adopted client keeps the identity its network cards gave it, and the firmware id is pinned', async () => {
  for (const Known of [{ Adopted: true }, { Adopted: false, ServerIdentityLock: 'server-a' }]) {
    const profileRoot = tempDir('showtrak-slow-adopted-');
    seedAdopted(profileRoot, 'uuid-nics', { Source: 'mac', Witness: NIC });
    seedProfile(profileRoot, { ...readProfile(profileRoot), ...Known });

    let { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE, { nics: NIC });
    assert.equal((await Manager.GetProfile()).UUID, 'uuid-nics');
    const Stored = readProfile(profileRoot);
    assert.equal(Stored.UUID, 'uuid-nics');
    assert.equal(Stored.Adopted, Known.Adopted);
    assert.deepEqual(Stored.Identity, {
      Version: 1,
      ResolvedAt: 1,
      Source: 'mac',
      Witness: NIC,
      PinnedSource: 'firmware',
      PinnedWitness: 'firmware-source',
    });

    // Known by its firmware from now on, whatever becomes of the cards...
    const Before = fs.readFileSync(path.join(profileRoot, 'Profile.json'), 'utf-8');
    for (const nics of [NIC, '']) {
      ({ Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE, { nics }));
      assert.equal((await Manager.GetProfile()).UUID, 'uuid-nics');
      assert.equal(fs.readFileSync(path.join(profileRoot, 'Profile.json'), 'utf-8'), Before);
    }
    ({ Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE, { nics: '3c970eaabbcc' }));
    assert.equal((await Manager.GetProfile()).UUID, 'uuid-nics');
    assert.equal(readProfile(profileRoot).Identity.Witness, '3c970eaabbcc');

    // ...and by its cards at a start where the firmware is slow again. The pin
    // survives one of those.
    ({ Manager } = loadProfileManager(profileRoot, {
      UUID: 'uuid-other',
      Source: 'mac',
      Witness: '3c970eaabbcc|b8e856112233',
    }));
    assert.equal((await Manager.GetProfile()).UUID, 'uuid-nics');
    assert.equal(readProfile(profileRoot).Identity.Witness, '3c970eaabbcc|b8e856112233');
    assert.equal(readProfile(profileRoot).Identity.PinnedWitness, 'firmware-source');
  }
});

test('a clone of an identity made from network cards gets its own UUID when the firmware answers', async () => {
  const Clone = { UUID: 'uuid-clone', Source: 'firmware', Witness: 'firmware-clone' };
  for (const [Source, Pin] of [
    ['mac', {}],
    ['vmmac', {}],
    ['mac', { PinnedSource: 'firmware', PinnedWitness: 'firmware-source' }],
    ['vmmac', { PinnedSource: 'firmware', PinnedWitness: 'firmware-source' }],
  ]) {
    const profileRoot = tempDir('showtrak-slow-clone-');
    seedAdopted(profileRoot, 'uuid-nics', { Source, Witness: NIC, ...Pin });

    const { Manager } = loadProfileManager(profileRoot, Clone, { nics: '3c970eaabbcc' });
    assert.equal(
      (await Manager.GetProfile()).UUID,
      'uuid-clone',
      `${Source} ${JSON.stringify(Pin)}`
    );
    const { Identity } = readProfile(profileRoot);
    assert.equal(Identity.Source, 'firmware');
    assert.equal(Identity.PinnedSource, undefined);
  }

  // With the source machine's network card moved into it, the pin still tells.
  const profileRoot = tempDir('showtrak-slow-clone-nic-');
  seedAdopted(profileRoot, 'uuid-nics', {
    Source: 'mac',
    Witness: NIC,
    PinnedSource: 'firmware',
    PinnedWitness: 'firmware-source',
  });
  const { Manager } = loadProfileManager(profileRoot, Clone, { nics: NIC });
  assert.equal((await Manager.GetProfile()).UUID, 'uuid-clone');
});

test('with no network card up there is nothing to tell a clone by, so the profile is left alone', async () => {
  const profileRoot = tempDir('showtrak-slow-no-nic-');
  seedAdopted(profileRoot, 'uuid-nics', { Source: 'mac', Witness: NIC });
  const Before = readProfile(profileRoot);

  let { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE, { nics: '' });
  assert.equal((await Manager.GetProfile()).UUID, 'uuid-nics');
  assert.deepEqual(readProfile(profileRoot), Before);

  // It is settled at the next look that has one.
  ({ Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE, { nics: NIC }));
  assert.equal((await Manager.GetProfile()).UUID, 'uuid-nics');
  assert.equal(readProfile(profileRoot).Identity.PinnedWitness, 'firmware-source');
});

test('a UUID is not replaced before a slow firmware has been given its time', async () => {
  // Another network card, and no answer from the firmware at first: by the cards
  // alone this would be a clone. Asked again, the pinned firmware id says it is
  // the same machine.
  const Moved = { UUID: 'uuid-moved', Source: 'mac', Witness: '3c970eaabbcc' };
  const profileRoot = tempDir('showtrak-slow-sure-');
  seedAdopted(profileRoot, 'uuid-nics', {
    Source: 'mac',
    Witness: NIC,
    PinnedSource: 'firmware',
    PinnedWitness: 'firmware-source',
  });
  const { Manager } = loadProfileManager(profileRoot, Moved, {
    later: SOURCE_MACHINE,
    nics: Moved.Witness,
  });
  assert.equal((await Manager.GetProfile()).UUID, 'uuid-nics');
  assert.equal(readProfile(profileRoot).Identity.Witness, '3c970eaabbcc');

  // A real clone, just as slow: it ends up with the identity of its firmware,
  // and not with a second one from its cards that would change again.
  const cloneRoot = tempDir('showtrak-slow-sure-clone-');
  seedAdopted(cloneRoot, 'uuid-nics', { Source: 'mac', Witness: NIC });
  const Clone = loadProfileManager(cloneRoot, Moved, {
    later: { UUID: 'uuid-clone', Source: 'firmware', Witness: 'firmware-clone' },
    nics: Moved.Witness,
  }).Manager;
  assert.equal((await Clone.GetProfile()).UUID, 'uuid-clone');
  assert.equal(readProfile(cloneRoot).Identity.Source, 'firmware');
});
