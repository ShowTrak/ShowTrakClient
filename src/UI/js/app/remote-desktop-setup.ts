// The guided setup of Remote Desktop: a dialog that goes through what somebody has
// to approve at this machine, one step at a time, and turns it on at the end. What
// each step says is in ./lib/remote-desktop-setup-model; what is missing is decided
// by the main process.
//
// The mode is only saved once it can work, so leaving at any point changes nothing.
import type {
  IpcResult,
  RemoteDesktopSetup,
  RemoteDesktopSetupStep,
  RemoteDesktopStatus,
} from '@showtrak/protocol/client';
import { byId, onOnly, setNotice, setText } from './lib/dom';
import {
  CHECKING,
  GetBlockedModel,
  GetDoneModel,
  GetStepModel,
  NextStep,
  OPEN,
  PlanSetup,
  WithStep,
} from './lib/remote-desktop-setup-model';

// How often to look whether a permission was given. Only while a step waits for
// one and this window can be seen.
const CHECK_EVERY_MS = 1000;
// Waiting this long, a step says what else it could be.
const HELP_AFTER_CHECKS = 10;

type Phase = 'step' | 'checking' | 'blocked' | 'done';

/** The main button once there are no steps left. */
const NEXT = { step: null, checking: null, blocked: 'Try Again', done: 'Done' };

interface Run {
  Setup: RemoteDesktopSetup;
  Phase: Phase;
  Step: RemoteDesktopSetupStep | null;
  /** System Settings was opened for these. */
  Opened: Set<RemoteDesktopSetupStep>;
  /** How often this step has looked since then. */
  Checks: number;
  ServiceSkipped: boolean;
  /** Something is under way that a second click must not start again. */
  Busy: boolean;
  Failure: string | null;
}

let Status: RemoteDesktopStatus | null = null;
let Current: Run | null = null;
let Timer: ReturnType<typeof setTimeout> | undefined;
let ShowOnTab: (Status: RemoteDesktopStatus) => void = () => undefined;

function Dialog(): HTMLDialogElement | null {
  return byId<HTMLDialogElement>('REMOTE_DESKTOP_SETUP');
}

/** The result of a call, or an error saying why there is none. */
async function Ask<T>(Call: Promise<IpcResult<T>>): Promise<T> {
  const [Err, Result] = await Call;
  if (Err) throw new Error(String(Err));
  return Result as T;
}

function Reason(Err: unknown): string {
  return String((Err as Error | null)?.message || Err);
}

// ---- Painting -------------------------------------------------------------------

function SetButton(Id: string, Label: string | null, Disabled = false): void {
  const Button = byId<HTMLButtonElement>(Id);
  if (!Button) return;
  Button.hidden = Label === null;
  Button.disabled = Disabled;
  if (Label !== null) setText(Button, Label);
}

/** Offer to restart this app, or not. Its button's tooltip says what that does. */
function ShowRestart(When: string | null): void {
  setText(byId('SETUP_RESTART_TEXT'), When ?? '');
  const Row = byId('SETUP_RESTART');
  if (Row) Row.hidden = When === null;
}

function PaintStep(Now: Run, Step: RemoteDesktopSetupStep, State: RemoteDesktopStatus): void {
  const Model = GetStepModel(Step, Now.Setup, State);
  const Opened = Now.Opened.has(Step);
  setText(byId('SETUP_PROGRESS'), Model.progress);
  setText(byId('SETUP_TITLE'), Model.title);
  setNotice(byId('SETUP_TEXT'), (Opened && Model.after) || Model.text);
  const Slow = Opened && Now.Checks >= HELP_AFTER_CHECKS;
  setNotice(byId('SETUP_HELP'), Slow ? Model.notListed : null);
  byId('SETUP_DRAWING')?.setAttribute('data-drawing', Model.drawing);
  setText(byId('SETUP_DRAWING_TITLE'), Model.drawingTitle);

  const Waiting = Step === 'service' ? Now.Busy : Opened;
  setNotice(
    byId('SETUP_WAITING_TEXT'),
    Waiting ? `Waiting for ${Step === 'service' ? 'Windows' : 'macOS'}...` : null
  );
  ShowRestart(Slow ? Model.alreadyOn : null);

  // Screen Recording was given: that is enough to look on.
  const ViewIsReady = Step === 'accessibility' && State.Missing.view.length === 0;
  SetButton('BTN_SETUP_VIEW', ViewIsReady && State.Mode !== 'view' ? 'Use View Only' : null);
  SetButton('BTN_SETUP_CANCEL', 'Cancel', Step === 'service' && Now.Busy);
  SetButton('BTN_SETUP_SKIP', Step === 'service' ? 'Skip' : null, Now.Busy);
  // macOS asks once. When it does not, the second click opens the page.
  SetButton('BTN_SETUP_NEXT', Opened ? OPEN : Model.action, Now.Busy);
}

function PaintOutcome(Now: Run, State: RemoteDesktopStatus): void {
  const Mac = State.MacVersion !== null;
  const Model =
    Now.Phase === 'done'
      ? GetDoneModel(Now.Setup.Mode, State)
      : Now.Phase === 'checking'
        ? CHECKING
        : GetBlockedModel(Mac);
  setText(byId('SETUP_PROGRESS'), '');
  setText(byId('SETUP_TITLE'), Model.title);
  setNotice(byId('SETUP_TEXT'), Model.text);
  setNotice(byId('SETUP_HELP'), Model.note);
  setNotice(byId('SETUP_WAITING_TEXT'), Now.Phase === 'checking' ? 'Taking a picture...' : null);

  const Blocked = Now.Phase === 'blocked';
  ShowRestart(Blocked && Mac ? '' : null);
  SetButton('BTN_SETUP_VIEW', null);
  SetButton('BTN_SETUP_CANCEL', Now.Phase === 'done' ? null : 'Cancel');
  SetButton('BTN_SETUP_SKIP', Blocked && Mac ? OPEN : null, Now.Busy);
  SetButton('BTN_SETUP_NEXT', NEXT[Now.Phase], Now.Busy);
}

let Painted = '';

function Paint(): void {
  const Box = Dialog();
  if (!Box || !Current || !Status) return;
  Box.dataset.phase = Current.Phase;
  if (Current.Phase === 'step' && Current.Step) PaintStep(Current, Current.Step, Status);
  else PaintOutcome(Current, Status);
  setNotice(byId('SETUP_ERROR'), Current.Failure);
  if (!Box.open) Box.showModal();

  // Something else to read: from its heading on, for a screen reader too.
  const Page = `${Current.Phase} ${Current.Step}`;
  if (Page === Painted) return;
  Painted = Page;
  byId('SETUP_BODY')?.scrollTo(0, 0);
  byId('SETUP_TITLE')?.focus();
}

// ---- Going through it --------------------------------------------------------------

/** Look again in a moment, if this step waits for a permission and anybody can see it. */
function Watch(): void {
  clearTimeout(Timer);
  Timer = undefined;
  const Waiting = Current?.Phase === 'step' && Current.Step !== 'service';
  if (!Waiting || document.visibilityState !== 'visible') return;
  Timer = setTimeout(() => void Check(), CHECK_EVERY_MS);
}

async function Check(): Promise<void> {
  const Now = Current;
  if (!Now) return;
  try {
    if (Now.Step && Now.Opened.has(Now.Step)) Now.Checks += 1;
    ShowOnTab(await Ask(window.API.CheckRemoteDesktop()));
  } catch {
    // The next look may do better.
  }
  if (Current === Now) Watch();
}

/** On to the first step still to do, or to turning it on. */
function Proceed(): void {
  if (!Current || !Status) return;
  const Step = NextStep(Current.Setup, Status, Current.ServiceSkipped);
  if (!Step) {
    void Finish(Current);
    return;
  }
  if (Step !== Current.Step) {
    Current.Failure = null;
    Current.Checks = 0;
  }
  Current.Setup = WithStep(Current.Setup, Step);
  Current.Phase = 'step';
  Current.Step = Step;
  Paint();
  Watch();
}

async function Finish(Now: Run): Promise<void> {
  Now.Phase = 'checking';
  Now.Step = null;
  Now.Failure = null;
  Watch();
  try {
    // Said to be allowed is not the same as working: macOS can go by an older
    // answer until this app is restarted.
    if (Now.Setup.Steps.includes('screen-recording')) {
      Paint();
      await Ask(window.API.TestRemoteDesktopPicture());
    }
    if (Current !== Now) return;
    const State = await Ask(window.API.SetRemoteDesktopMode(Now.Setup.Mode));
    void window.API.EndRemoteDesktopSetup();
    Now.Phase = 'done';
    ShowOnTab(State);
  } catch (Err) {
    Now.Phase = 'blocked';
    Now.Failure = Reason(Err);
  }
  if (Current === Now) Paint();
}

/** Do what a button is for. The step stays, with the reason, when it does not work. */
async function Act(Now: Run, Work: () => Promise<void>): Promise<void> {
  if (Now.Busy) return;
  Now.Busy = true;
  Now.Failure = null;
  Paint();
  try {
    await Work();
  } catch (Err) {
    Now.Failure = Reason(Err);
  }
  Now.Busy = false;
  if (Current === Now) Paint();
}

function OpenSettings(Now: Run, Permission: 'screen-recording' | 'accessibility'): void {
  void Act(Now, async () => {
    await Ask(window.API.OpenRemoteDesktopPermission(Permission, Now.Setup));
    Now.Opened.add(Permission);
  });
}

function OnNext(): void {
  const Now = Current;
  if (!Now || Now.Phase === 'done') {
    Close();
  } else if (Now.Phase === 'blocked') {
    Proceed();
  } else if (Now.Step === 'service') {
    void Act(Now, async () => {
      ShowOnTab(await Ask(window.API.InstallRemoteDesktopService()));
    }).then(() => {
      if (Current === Now && !Now.Failure) Proceed();
    });
  } else if (Now.Step) {
    OpenSettings(Now, Now.Step);
  }
}

function OnSkip(): void {
  if (Current?.Phase === 'blocked') {
    OpenSettings(Current, 'screen-recording');
  } else if (Current) {
    Current.ServiceSkipped = true;
    Proceed();
  }
}

function OnViewOnly(): void {
  if (!Current) return;
  Current.Setup = { ...Current.Setup, Mode: 'view' };
  Proceed();
}

/** Leave it. Whatever was given stays given, and the mode stays what it was. */
function Close(): void {
  // An approval that Windows is asking for cannot be taken back from here.
  if (Current?.Busy && Current.Step === 'service') return;
  if (Current && Current.Phase !== 'done') void window.API.EndRemoteDesktopSetup();
  Current = null;
  Painted = '';
  Watch();
  Dialog()?.close();
}

/** How things stand now, from the main process. */
export function NoteSetupStatus(State: RemoteDesktopStatus): void {
  Status = State;
  if (Current?.Phase === 'step' && !Current.Busy) Proceed();
}

function Begin(Setup: RemoteDesktopSetup): void {
  Current = {
    Setup,
    Phase: 'step',
    Step: null,
    Opened: new Set(),
    Checks: 0,
    ServiceSkipped: false,
    Busy: false,
    Failure: null,
  };
  Proceed();
}

/** Go through what is missing for `Mode`. False when nothing is: it can just be turned on. */
export function StartSetup(Mode: RemoteDesktopSetup['Mode']): boolean {
  if (!Status || Current) return true;
  const Setup = PlanSetup(Mode, Status);
  if (Setup.Steps.length === 0) return false;
  Begin(Setup);
  return true;
}

/** Go on where this app was restarted for the setup, if it was. */
export function ResumeSetup(): void {
  if (Status?.Resume && !Current) Begin(Status.Resume);
}

export function BindSetup(Show: (Status: RemoteDesktopStatus) => void): void {
  ShowOnTab = Show;
  onOnly(byId('BTN_SETUP_NEXT'), 'click', OnNext);
  onOnly(byId('BTN_SETUP_SKIP'), 'click', OnSkip);
  onOnly(byId('BTN_SETUP_VIEW'), 'click', OnViewOnly);
  onOnly(byId('BTN_SETUP_CANCEL'), 'click', Close);
  onOnly(byId('BTN_SETUP_RESTART'), 'click', () => {
    const Now = Current;
    if (!Now) return;
    void Act(Now, async () => {
      await Ask(window.API.RestartForRemoteDesktopSetup(Now.Setup));
    });
  });
  // Escape.
  onOnly(Dialog(), 'cancel', (Event) => {
    Event.preventDefault();
    Close();
  });
  // Closed by the browser all the same, which it does on a second Escape.
  onOnly(Dialog(), 'close', Close);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void Check();
    else Watch();
  });
}
