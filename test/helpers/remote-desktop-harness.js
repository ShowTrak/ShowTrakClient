// Loads src/Modules/RemoteDesktop/index.ts with everything around it replaced:
// the machine it is on, the process that makes the pictures, and Electron. What
// is left is what it decides.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSilentLogger } = require('../test-helpers');

const MODULE_PATH = path.join(
  __dirname,
  '..',
  '..',
  'dist',
  'Modules',
  'RemoteDesktop',
  'index.js'
);

const SCREENS = [
  {
    id: 11,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    size: { width: 1920, height: 1080 },
    scaleFactor: 1,
    rotation: 0,
  },
  {
    id: 22,
    bounds: { x: 1920, y: 0, width: 1280, height: 1024 },
    size: { width: 1280, height: 1024 },
    scaleFactor: 1,
    rotation: 0,
  },
];

const MACHINE = {
  Platform: 'linux',
  Display: 'x11',
  Permissions: null,
  Program: true,
  Service: null,
};

/** The pixels behind a still, as Electron hands them over. */
function fakeImage(Pixels, { width = 480, height = 270 } = {}) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.from(Pixels),
    toJPEG: (Quality) => Buffer.from(`jpeg ${Quality} ${Pixels}`),
  };
}

function loadRemoteDesktop(t, { machine = {}, mocks = {}, startSource = null } = {}) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-remote-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const World = { Machine: { ...MACHINE, ...machine }, Displays: structuredClone(SCREENS) };
  const Broadcasts = [];
  const Logged = [];
  const Sources = [];
  const Captures = [];
  const Programs = [];
  const Watchers = new Set();
  const StartSource =
    startSource ??
    ((Options) => {
      const Source = {
        ...Options,
        said: [],
        AllowControl: (On) => Source.said.push(['allow-control', On]),
        Stop: (Reason) => Source.said.push(['stop', Reason]),
        end: (End) => Options.OnEnded({ Error: null, ...End }),
      };
      Sources.push(Source);
      return Source;
    });
  // Lazy requires happen when something is asked for, long after loading, so the
  // replacements stay in place for the whole test.
  const Module = require('node:module');
  const Load = Module._load;
  const Availability = require(path.join(path.dirname(MODULE_PATH), 'availability.js'));
  const Replaced = {
    // Until a test chooses, what it is on the machine above, whatever this runs on.
    './availability': { ...Availability, DefaultMode: () => Availability.DefaultMode('linux') },
    '../AppData': { Manager: { GetProfileDirectory: () => Dir } },
    '../Logger': {
      CreateLogger: () =>
        createSilentLogger({
          log: (...Args) => Logged.push(Args.join(' ')),
          warn: (...Args) => Logged.push(Args.join(' ')),
        }),
    },
    '../Broadcast': { Manager: { emit: (...Args) => Broadcasts.push(Args), on: () => {} } },
    '../ServerTrust': { Manager: { Get: () => ({ Certificate: 'pinned' }) } },
    './machine': {
      ReadMachine: () => World.Machine,
      // New ones each time, as Electron does.
      ListDisplays: () => structuredClone(World.Displays),
      WatchDisplays: (OnChange) => {
        Watchers.add(OnChange);
        return () => Watchers.delete(OnChange);
      },
      InputBounds: (Shown) => Shown.bounds,
    },
    './source': {
      CommandFor: (Options) => ({
        File: 'program',
        Args: Options.UseService ? ['session', '--service'] : ['session'],
      }),
      StartSource,
    },
    './still-program': {
      CreateStillProgram: () => {
        const Program = { asked: [], ended: 0, End: () => (Program.ended += 1) };
        // Null is what it answers where it cannot: unless a test says so, here.
        Program.Take = async (Ask) => {
          Program.asked.push(Ask);
          return World.Program ? World.Program(Ask) : null;
        };
        Programs.push(Program);
        return Program;
      },
    },
    electron: {
      desktopCapturer: {
        getSources: async (Options) => {
          Captures.push(Options);
          await World.Capturing;
          return World.Displays.map((Display) => ({
            display_id: String(Display.id),
            thumbnail: fakeImage(`pixels of ${Display.id}`),
          }));
        },
      },
    },
    ...mocks,
  };
  Module._load = function load(Request, Parent, ...Rest) {
    const Own = /[/\\]RemoteDesktop[/\\][^/\\]+\.js$/.test(Parent?.filename ?? '');
    if (Own && Object.hasOwn(Replaced, Request)) return Replaced[Request];
    return Load.call(this, Request, Parent, ...Rest);
  };
  t.after(() => (Module._load = Load));
  for (const Key of Object.keys(require.cache)) {
    if (/[/\\]dist[/\\]Modules[/\\]RemoteDesktop[/\\]/.test(Key)) delete require.cache[Key];
  }
  const Fresh = require(MODULE_PATH).Manager;

  const Exits = [];
  return {
    Manager: Fresh,
    World,
    File: path.join(Dir, 'RemoteDesktop.json'),
    Broadcasts,
    Logged,
    Sources,
    Captures,
    Programs,
    Exits,
    Sink: { Exit: (...Args) => Exits.push(Args) },
    /** Electron saying that something about the monitors changed. */
    displaysChanged: () => [...Watchers].forEach((OnChange) => OnChange()),
    watchers: () => Watchers.size,
  };
}

const TOKEN = 'ab'.repeat(32);
const ENDPOINT = { Address: '10.0.0.9', Port: 3000, Certificate: 'pinned' };
const request = (Overrides = {}) => ({
  SessionID: 'r1',
  Token: TOKEN,
  Display: { ScreenNumber: 1, SessionID: '11' },
  Preset: 'balanced',
  ...Overrides,
});

module.exports = { loadRemoteDesktop, fakeImage, request, ENDPOINT, TOKEN, SCREENS };
