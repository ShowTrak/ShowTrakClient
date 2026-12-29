const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// The guided setup of Remote Desktop in the config window: what each step says
// (lib/remote-desktop-setup-model.ts) and the way through them
// (remote-desktop-setup.ts), over a stand-in for its dialog.

const APP = path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app');
const Model = require(path.join(APP, 'lib', 'remote-desktop-setup-model.js'));

const status = (Overrides) => ({
  Mode: 'off',
  Detail: '',
  Supported: true,
  Missing: { control: [], view: [] },
  MacVersion: null,
  Resume: null,
  Service: null,
  ...Overrides,
});
const mac = (Screen, Access, Overrides) =>
  status({
    MacVersion: '27.3',
    Missing: {
      control: [...(Screen ? [] : ['screen-recording']), ...(Access ? [] : ['accessibility'])],
      view: Screen ? [] : ['screen-recording'],
    },
    ...Overrides,
  });
const windows = (State = 'not-installed', Overrides) => {
  const Missing = State === 'installed' ? [] : ['service'];
  return status({
    Service: { State, Busy: false },
    Missing: { control: Missing, view: Missing },
    ...Overrides,
  });
};

// ---- What it says -----------------------------------------------------------------

test('the page to look for goes by the version of macOS', () => {
  const Setup = { Mode: 'control', Steps: ['screen-recording', 'accessibility'] };
  const page = (Step, MacVersion) => {
    const Text = Model.GetStepModel(Step, Setup, status({ MacVersion }));
    return [Text.drawingTitle, Text.drawing];
  };
  assert.deepEqual(page('screen-recording', '13.6.1'), ['Screen Recording', 'switch']);
  assert.deepEqual(page('screen-recording', '14.0'), ['Screen & System Audio Recording', 'switch']);
  assert.deepEqual(page('accessibility', '26.4'), ['Accessibility', 'switch']);
  assert.deepEqual(page('accessibility', '27.2.1'), ['Device Control and Data Access', 'switch']);
  for (const Newest of ['27.3', '28.0', 'unknown']) {
    assert.deepEqual(page('accessibility', Newest), ['System & App Protection Override', 'add']);
  }
});

test('only what is missing is planned, and the service only when turning it on', () => {
  const plan = (Mode, Status) => Model.PlanSetup(Mode, Status).Steps;
  assert.deepEqual(plan('control', mac(false, false)), ['screen-recording', 'accessibility']);
  assert.deepEqual(plan('view', mac(false, false)), ['screen-recording']);
  assert.deepEqual(plan('control', mac(true, false, { Mode: 'view' })), ['accessibility']);
  assert.deepEqual(plan('control', windows()), ['service']);
  assert.deepEqual(plan('control', windows('not-installed', { Mode: 'view' })), []);
});

test('the end only says what will not work', () => {
  const note = (Status) => Model.GetDoneModel('control', Status).note;
  assert.equal(note(mac(true, true)), null);
  assert.match(note(windows()), /lock screen/);
  assert.equal(note(windows('installed')), null);
});

// ---- The way through it --------------------------------------------------------------

/** An element that takes whatever is written on it. */
function element(Id) {
  const Handlers = {};
  return {
    id: Id,
    hidden: false,
    disabled: false,
    textContent: '',
    dataset: {},
    open: false,
    setAttribute() {},
    replaceChildren() {},
    scrollTo() {},
    focus() {
      global.document.activeElement = this;
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
    addEventListener: (Type, Handler) => (Handlers[Type] = Handler),
    removeEventListener() {},
    fire: (Type) => Handlers[Type]?.({ preventDefault() {} }),
  };
}

/** The setup over a machine that is `World.Status`, with what it asked for in `Calls`. */
function load(t, Status) {
  const Elements = new Map();
  const byId = (Id) => {
    if (!Elements.has(Id)) Elements.set(Id, element(Id));
    return Elements.get(Id);
  };
  const World = { Status, Picture: null, Service: null };
  const Calls = [];
  const answer =
    (Name, Result) =>
    async (...Args) => {
      Calls.push([Name, ...Args]);
      return Result(...Args);
    };
  const API = {
    CheckRemoteDesktop: answer('check', () => [null, World.Status]),
    OpenRemoteDesktopPermission: answer('open', () => [null, true]),
    TestRemoteDesktopPicture: answer('picture', () => [World.Picture, true]),
    RestartForRemoteDesktopSetup: answer('restart', () => [null, true]),
    EndRemoteDesktopSetup: answer('end', () => [null, true]),
    InstallRemoteDesktopService: answer('install', () => {
      if (World.Service) return [World.Service, null];
      World.Status = windows('installed');
      return [null, World.Status];
    }),
    SetRemoteDesktopMode: answer('mode', (Mode) => {
      World.Status = { ...World.Status, Mode };
      return [null, World.Status];
    }),
  };
  const Listeners = {};
  const Before = [global.window, global.document];
  global.window = { API };
  global.document = {
    getElementById: byId,
    createElement: element,
    visibilityState: 'visible',
    addEventListener: (Type, Handler) => (Listeners[Type] = Handler),
  };
  t.after(() => ([global.window, global.document] = Before));
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const File = path.join(APP, 'remote-desktop-setup.js');
  delete require.cache[require.resolve(File)];
  const Setup = require(File);
  Setup.BindSetup((Now) => Setup.NoteSetupStatus(Now));
  Setup.NoteSetupStatus(Status);
  const settle = async () => {
    for (let Turn = 0; Turn < 10; Turn += 1) await Promise.resolve();
  };
  return {
    Setup,
    World,
    title: () => byId('SETUP_TITLE').textContent,
    isOpen: () => byId('REMOTE_DESKTOP_SETUP').open,
    byId,
    taken: () => Calls.splice(0).map(([Name, Arg]) => (Name === 'mode' ? `mode ${Arg}` : Name)),
    click: async (Name) => {
      byId(`BTN_SETUP_${Name}`).fire('click');
      await settle();
    },
    /** A second goes by. */
    second: async () => {
      t.mock.timers.tick(1000);
      await settle();
    },
    show: async (Visible) => {
      global.document.visibilityState = Visible ? 'visible' : 'hidden';
      Listeners.visibilitychange();
      await settle();
    },
    settle,
  };
}

const SCREEN = 'Allow screen recording';
const CONTROL = 'Allow mouse and keyboard control';
const ON = 'Remote Desktop is on';

test('step by step: each permission is noticed, and it is turned on at the very end', async (t) => {
  const H = load(t, mac(false, false));
  assert.equal(H.Setup.StartSetup('control'), true);
  assert.deepEqual([H.title(), H.byId('SETUP_PROGRESS').textContent], [SCREEN, 'Step 1 of 2']);
  assert.equal(global.document.activeElement.id, 'SETUP_TITLE');
  await H.click('NEXT');
  assert.deepEqual(H.taken(), ['open']);
  await H.second();
  assert.deepEqual([H.title(), H.taken()], [SCREEN, ['check']]);
  H.World.Status = mac(true, false);
  await H.second();
  assert.deepEqual([H.title(), H.byId('SETUP_PROGRESS').textContent], [CONTROL, 'Step 2 of 2']);
  H.World.Status = mac(true, true);
  await H.second();
  assert.deepEqual(
    [H.title(), H.taken()],
    [ON, ['check', 'check', 'picture', 'mode control', 'end']]
  );
  await H.second();
  assert.deepEqual(H.taken(), [], 'nothing keeps looking');
  await H.click('NEXT');
  assert.equal(H.isOpen(), false);
});

test('what else it could be is only said when it takes a while', async (t) => {
  const H = load(t, mac(true, false, { MacVersion: '26.4' }));
  H.Setup.StartSetup('control');
  const shown = () => ['HELP', 'RESTART'].map((Id) => !H.byId(`SETUP_${Id}`).hidden);
  for (let Second = 0; Second < 20; Second += 1) await H.second();
  assert.deepEqual(shown(), [false, false], 'nothing was opened yet');
  await H.click('NEXT');
  await H.second();
  assert.deepEqual(shown(), [false, false]);
  for (let Second = 0; Second < 10; Second += 1) await H.second();
  assert.deepEqual(shown(), [true, true]);
  assert.match(H.byId('SETUP_RESTART_TEXT').textContent, /Remove it with -/);
});

test('with nothing missing there is nothing to go through', (t) => {
  const H = load(t, mac(true, true));
  assert.equal(H.Setup.StartSetup('control'), false);
  assert.equal(H.isOpen(), false);
});

test('left in the middle, however that is done, it is not turned on', async (t) => {
  const H = load(t, mac(false, false));
  for (const leave of [
    () => H.click('CANCEL'),
    () => H.byId('REMOTE_DESKTOP_SETUP').fire('cancel'),
    () => H.byId('REMOTE_DESKTOP_SETUP').fire('close'),
  ]) {
    H.Setup.StartSetup('control');
    assert.equal(H.isOpen(), true);
    await leave();
    await H.second();
    assert.deepEqual([H.isOpen(), H.taken()], [false, ['end']]);
  }
});

test('a picture that comes in after it was left turns nothing on', async (t) => {
  const H = load(t, mac(false, true));
  H.Setup.StartSetup('control');
  let taken;
  window.API.TestRemoteDesktopPicture = () => new Promise((Resolve) => (taken = Resolve));
  H.World.Status = mac(true, true);
  await H.second();
  await H.click('CANCEL');
  taken([null, true]);
  await H.settle();
  assert.deepEqual([H.isOpen(), H.taken()], [false, ['check', 'end']]);
});

test('without the second permission it can be used to look on', async (t) => {
  const H = load(t, mac(true, false));
  H.Setup.StartSetup('control');
  assert.equal(H.byId('BTN_SETUP_VIEW').hidden, false);
  await H.click('VIEW');
  assert.deepEqual([H.title(), H.taken()], [ON, ['mode view', 'end']]);
});

test('allowed but without a picture it stays off, and can be tried again', async (t) => {
  const H = load(t, mac(false, true));
  H.World.Picture = 'The screen gave no picture';
  H.Setup.StartSetup('view');
  H.World.Status = mac(true, true);
  await H.second();
  assert.match(H.title(), /does not work yet/);
  assert.equal(H.byId('SETUP_ERROR').textContent, 'The screen gave no picture');
  assert.equal(H.byId('SETUP_RESTART').hidden, false);
  assert.deepEqual(H.taken(), ['check', 'picture']);
  H.World.Picture = null;
  await H.click('NEXT');
  assert.deepEqual([H.title(), H.taken()], [ON, ['picture', 'mode view', 'end']]);
});

test('nothing looks while the window cannot be seen, and at once when it can', async (t) => {
  const H = load(t, mac(false, true));
  H.Setup.StartSetup('view');
  await H.show(false);
  for (let Second = 0; Second < 5; Second += 1) await H.second();
  assert.deepEqual(H.taken(), []);
  H.World.Status = mac(true, true);
  await H.show(true);
  assert.equal(H.title(), ON);
});

test('after a restart it goes on where it was, with the steps counted as before', (t) => {
  const Resume = { Mode: 'control', Steps: ['screen-recording', 'accessibility'] };
  const H = load(t, mac(true, false, { Resume }));
  H.Setup.ResumeSetup();
  assert.deepEqual([H.title(), H.byId('SETUP_PROGRESS').textContent], [CONTROL, 'Step 2 of 2']);
  const Other = load(t, mac(true, false));
  Other.Setup.ResumeSetup();
  assert.equal(Other.isOpen(), false);
});

test('Windows: the service is installed, or skipped, or refused', async (t) => {
  const H = load(t, windows());
  H.Setup.StartSetup('control');
  await H.click('NEXT');
  assert.deepEqual([H.title(), H.taken()], [ON, ['install', 'mode control', 'end']]);

  const Skipped = load(t, windows());
  Skipped.Setup.StartSetup('control');
  await Skipped.click('SKIP');
  assert.deepEqual([Skipped.title(), Skipped.taken()], [ON, ['mode control', 'end']]);

  const Refused = load(t, windows());
  Refused.World.Service = 'It was not allowed.';
  Refused.Setup.StartSetup('control');
  await Refused.click('NEXT');
  assert.equal(Refused.title(), 'Install the desktop service');
  assert.equal(Refused.byId('SETUP_ERROR').textContent, 'It was not allowed.');
  assert.deepEqual(Refused.taken(), ['install']);
});
