const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSilentLogger, loadWithMocks } = require('./test-helpers');

// File Management on macOS: the folders it keeps from every app until somebody says yes
// (Modules/FileTransfer/folders.ts), and what the Access tab says of them
// (UI/js/app/file-management.ts). macOS itself is a stand-in here.

const DIST = path.join(__dirname, '..', 'dist');
const UI = path.join(__dirname, '..', 'dist-test', 'UI');
const settle = async () => {
  for (let Turn = 0; Turn < 50; Turn += 1) await Promise.resolve();
};

/** A Mac where looking into a folder waits until `answer` is called for it. */
function mac(t) {
  const Waiting = [];
  const Opened = [];
  const Closed = [];
  t.mock.method(fs.promises, 'readdir', async (Folder) => {
    if (Folder === '/Volumes') return ['.timemachine', 'USB'];
    throw Object.assign(new Error('none'), { code: 'ENOENT' });
  });
  t.mock.method(
    fs.promises,
    'opendir',
    (Folder) =>
      new Promise((Resolve, Reject) => {
        Waiting.push({
          Folder,
          answer: (Code) => {
            if (Code) Reject(Object.assign(new Error(Code), { code: Code }));
            else Resolve({ read: async () => null, close: async () => Closed.push(Folder) });
          },
        });
      })
  );
  const Folders = loadWithMocks(path.join(DIST, 'Modules', 'FileTransfer', 'folders.js'), {
    electron: {
      app: { getPath: (Name) => `/Users/x/${Name}` },
      shell: { openExternal: async (Url) => Opened.push(Url) },
    },
    '../Logger': { CreateLogger: () => createSilentLogger() },
  });
  /** What macOS asks about now, answered. */
  const next = async (Code) => {
    await settle();
    assert.equal(Waiting.length, 1, 'one question at a time');
    const { Folder, answer } = Waiting.shift();
    answer(Code);
    await settle();
    return Folder;
  };
  return { Folders, Waiting, Opened, Closed, next };
}

test('each folder is asked for in turn, then other disks, and what was refused is said', async (t) => {
  const { Folders, Waiting, Closed, next } = mac(t);
  Folders.AskForFolders(() => true);
  let Blocked = null;
  void Folders.BlockedFolders(() => true).then((Names) => (Blocked = Names));
  assert.equal(await next(), '/Users/x/desktop');
  assert.equal(await next('EPERM'), '/Users/x/documents');
  assert.equal(await next(), '/Users/x/downloads');
  assert.equal(await next('EPERM'), path.join('/Volumes', 'USB'));
  assert.equal(Blocked, null, 'not before every question is answered');
  // The look at how it ended, which asks nothing any more.
  await next();
  await next('EPERM');
  await next('ENOENT');
  assert.deepEqual(Blocked, ['Documents'], 'a folder that is missing is not one refused');
  assert.equal(Waiting.length, 0);
  assert.deepEqual(Closed, ['/Users/x/desktop', '/Users/x/downloads', '/Users/x/desktop']);
});

test('switched off again, nothing more is asked', async (t) => {
  const { Folders, Waiting, next } = mac(t);
  let On = true;
  Folders.AskForFolders(() => On);
  await settle();
  On = false;
  await next();
  assert.equal(Waiting.length, 0);
  assert.deepEqual(await Folders.BlockedFolders(() => On), []);
});

test('the page of System Settings is the one with the folders', async (t) => {
  const { Folders, Opened } = mac(t);
  await Folders.OpenFolderPage();
  assert.match(Opened[0], /\?Privacy_FilesAndFolders$/);
});

// ---- The Access tab ----------------------------------------------------------------

function tab(t) {
  const Elements = new Map();
  const byId = (Id) => {
    if (!Elements.has(Id)) {
      const Handlers = {};
      Elements.set(Id, {
        hidden: true,
        textContent: '',
        addEventListener: (Type, Handler) => (Handlers[Type] = Handler),
        removeEventListener() {},
        click: () => Handlers.click(),
      });
    }
    return Elements.get(Id);
  };
  const World = { Blocked: [], Looks: 0, Opened: 0, Listeners: {} };
  const Before = [global.window, global.document];
  global.window = {
    addEventListener: (Type, Handler) => (World.Listeners[Type] = Handler),
    API: {
      GetBlockedFolders: async () => {
        World.Looks += 1;
        return [null, World.Blocked];
      },
      OpenFolderPage: async () => (World.Opened += 1),
    },
  };
  global.document = { getElementById: byId, querySelectorAll: () => [] };
  t.after(() => ([global.window, global.document] = Before));
  const File = path.join(UI, 'js', 'app', 'file-management.js');
  delete require.cache[require.resolve(File)];
  const Tab = require(File);
  Tab.BindFileManagement();
  return { Tab, World, byId };
}

test('what macOS blocks is shown, until it is given in System Settings', async (t) => {
  const { Tab, World, byId } = tab(t);
  const Part = byId('FILE_MANAGEMENT_BLOCKED');
  World.Blocked = ['Desktop', 'Documents', 'Downloads'];
  Tab.ShowFileManagement(false);
  await settle();
  assert.deepEqual([World.Looks, Part.hidden], [0, true], 'off, so it is not looked at');

  Tab.ShowFileManagement(true);
  await settle();
  assert.equal(Part.hidden, false);
  const said = () => byId('FILE_MANAGEMENT_BLOCKED_HINT').textContent;
  assert.equal(said(), 'macOS blocks Desktop, Documents and Downloads.');
  byId('BTN_FILE_MANAGEMENT_SETTINGS').click();
  assert.equal(World.Opened, 1);

  World.Blocked = ['Desktop'];
  World.Listeners.focus();
  await settle();
  assert.equal(said(), 'macOS blocks Desktop.');
  World.Blocked = [];
  World.Listeners.focus();
  await settle();
  assert.equal(Part.hidden, true);
  const { Looks } = World;
  World.Listeners.focus();
  await settle();
  assert.equal(World.Looks, Looks, 'nothing is wrong, so nothing is looked at again');
});
