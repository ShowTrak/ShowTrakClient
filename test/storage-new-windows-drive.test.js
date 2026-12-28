// A drive that appears on Windows without a USB event, between two full listings
// (src/Modules/StorageMonitor/windows.ts).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const { createFakePowerShell } = require('./helpers/fake-powershell');

const GB = 1024 ** 3;
const LISTED = JSON.stringify([
  { Drive: 'C:', Label: 'Windows', FileSystem: 'NTFS', Size: 500 * GB, Free: GB, Type: 3 },
]);

test('it is noticed when it can be read, and said once', async () => {
  let drives = 'A2,C3,D5,E2,F2';
  const { PowerShell } = createFakePowerShell({
    host: (script) => {
      if (script.includes('DriveInfo')) return `\r\n${drives}\r\n`;
      return script.includes('MSFT_') ? '{"Health":{},"ReadOnly":{}}' : LISTED;
    },
  });
  const Windows = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'StorageMonitor', 'windows.js'),
    { '../Logger': { CreateLogger: () => createSilentLogger() }, '../PowerShell': PowerShell }
  );
  Windows._internal.Reset();

  const readable = new Set();
  const asked = [];
  const statfs = async (where) => {
    asked.push(where);
    if (!readable.has(where)) throw new Error('ENOENT');
    return { bsize: 4096, blocks: GB, bfree: GB };
  };
  const look = () => Windows.HasNewWindowsDrive(statfs);

  assert.equal(await look(), false, 'nothing to compare with yet');
  await Windows.CollectWindowsStorage({ Now: 1, StatFs: statfs });

  // An empty card reader has a letter but is no drive. Floppy drives, optical
  // drives and what is listed already are not touched.
  assert.equal(await look(), false);
  assert.deepEqual(asked, ['E:\\', 'F:\\']);

  readable.add('E:\\');
  assert.equal(await look(), true, 'a card was put in');
  assert.equal(await look(), false, 'one that the listing leaves out is said once');
  drives += ',Z4';
  assert.equal(await look(), true, 'a share is back');
  assert.ok(!asked.includes('Z:\\'), 'statfs never touches a share');
  readable.delete('E:\\');
  assert.equal(await look(), false);
  readable.add('E:\\');
  assert.equal(await look(), true, 'the card went and came back');
});
