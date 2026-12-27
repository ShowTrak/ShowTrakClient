// What is left of the settings when the profile file is damaged.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  SOURCE_MACHINE,
  loadProfileManager,
  seedAdopted,
  readProfile,
  tempDir,
} = require('./helpers/profile-identity');

test('a damaged profile keeps the manual server address', async () => {
  const Root = tempDir('st-profile-');
  seedAdopted(Root, 'uuid-source', { Source: 'firmware', Witness: 'firmware-source' });
  const Manual = path.join(Root, 'ManualServer.json');
  fs.writeFileSync(Manual, JSON.stringify({ Host: '10.9.0.5', Port: 3000 }));
  const { Manager } = loadProfileManager(Root, SOURCE_MACHINE);
  fs.writeFileSync(path.join(Root, 'Profile.json'), '');
  await Manager.GetProfile().catch(() => {});
  assert.equal(fs.existsSync(Manual), true);
  assert.equal(readProfile(Root).Adopted, false);
});
