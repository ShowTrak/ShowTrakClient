// A machine whose firmware is slow to say which machine it is.
//
// On Windows the question goes through PowerShell and WMI, which can take far
// longer than five seconds when neither is in memory yet: right after an
// install, or after switching on. The requirement these encode:
//   - the first start waits, so the UUID does not change at the second
//   - a client a server knows keeps its UUID, however late the answer comes
//   - a clone is still told from the machine its disk was copied from

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const {
  SOURCE_MACHINE,
  loadProfileManager,
  profileManagerPath,
  readProfile,
  seedAdopted,
  seedProfile,
  tempDir,
} = require('./helpers/profile-identity');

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

test('a client known by a pinned firmware id is kept when the firmware stays silent', async () => {
  const profileRoot = tempDir('showtrak-slow-silent-');
  seedAdopted(profileRoot, 'uuid-nics', {
    Source: 'mac',
    Witness: NIC,
    PinnedSource: 'firmware',
    PinnedWitness: 'firmware-source',
  });
  const Before = readProfile(profileRoot);

  // Another card, and the firmware gives no answer even when waited for.
  const { Manager } = loadProfileManager(profileRoot, {
    UUID: 'uuid-moved',
    Source: 'mac',
    Witness: '3c970eaabbcc',
  });
  assert.equal((await Manager.GetProfile()).UUID, 'uuid-nics');
  assert.deepEqual(readProfile(profileRoot), Before);
});

test('one shared network card is not enough to pin a firmware id by', async () => {
  // Cards added, or cards gone: this machine. Each with one of its own: may be
  // two machines that used the same USB adapter, so it gets its own identity.
  for (const [Cached, Now, Expected] of [
    [NIC, `3c970eaabbcc|${NIC}`, 'uuid-nics'],
    [`3c970eaabbcc|${NIC}`, NIC, 'uuid-nics'],
    [`3c970eaabbcc|${NIC}`, `${NIC}|f01898000001`, 'uuid-source'],
  ]) {
    const profileRoot = tempDir('showtrak-shared-card-');
    seedAdopted(profileRoot, 'uuid-nics', { Source: 'mac', Witness: Cached });
    const { Manager } = loadProfileManager(profileRoot, SOURCE_MACHINE, { nics: Now });
    assert.equal((await Manager.GetProfile()).UUID, Expected, `${Cached} -> ${Now}`);
  }
});

test('a slow clone gets its own UUID in its first run, not at its second start', async () => {
  const profileRoot = tempDir('showtrak-slow-clone-settle-');
  seedAdopted(profileRoot, 'uuid-source', { Source: 'firmware', Witness: 'firmware-source' });
  const Told = [];
  const { Manager } = loadProfileManager(profileRoot, FROM_NICS, {
    later: { UUID: 'uuid-clone', Source: 'firmware', Witness: 'firmware-clone' },
    nics: NIC,
    broadcast: (Name, Profile) => Told.push([Name, Profile.UUID]),
  });

  // The start itself does not wait: nothing says yet that this is a clone.
  assert.equal((await Manager.GetProfile()).UUID, 'uuid-source');
  assert.equal(await Manager.SettleIdentity(), true);
  assert.equal((await Manager.GetProfile()).UUID, 'uuid-clone');
  assert.equal(readProfile(profileRoot).UUID, 'uuid-clone');
  assert.deepEqual(Told, [['ProfileUpdated', 'uuid-clone']]);
});

test('settling the identity changes nothing on the machine the profile was made on', async () => {
  for (const [Identity, Live, later] of [
    // Quick, slow, and silent.
    [{ Source: 'firmware', Witness: 'firmware-source' }, SOURCE_MACHINE, SOURCE_MACHINE],
    [{ Source: 'firmware', Witness: 'firmware-source' }, FROM_NICS, SOURCE_MACHINE],
    [{ Source: 'firmware', Witness: 'firmware-source' }, FROM_NICS, FROM_NICS],
  ]) {
    const profileRoot = tempDir('showtrak-settle-');
    seedAdopted(profileRoot, 'uuid-source', Identity);
    const Before = readProfile(profileRoot);
    const { Manager } = loadProfileManager(profileRoot, Live, { later, nics: NIC });
    assert.equal(await Manager.SettleIdentity(), false);
    assert.deepEqual(readProfile(profileRoot), Before);
  }
});

test('what was written while the firmware was waited for is not undone', async () => {
  const profileRoot = tempDir('showtrak-slow-stale-');
  seedAdopted(profileRoot, 'uuid-nics', { Source: 'mac', Witness: NIC });
  const { Manager } = loadProfileManager(
    profileRoot,
    { UUID: 'uuid-moved', Source: 'mac', Witness: '3c970eaabbcc' },
    {
      later: SOURCE_MACHINE,
      nics: '3c970eaabbcc',
      // Unadopted meanwhile.
      whileWaiting: () => seedProfile(profileRoot, { ...readProfile(profileRoot), Adopted: false }),
    }
  );
  const Profile = await Manager.GetProfile();
  assert.equal(Profile.Adopted, false);
  assert.equal(readProfile(profileRoot).Adopted, false);
});
