// Remote Desktop on the Access tab: what the server may do with this screen, and
// the Windows desktop service. What to show is decided in ./lib/remote-desktop-model;
// the main process sends the state. Turning it on goes through ./remote-desktop-setup
// where somebody has to approve something first.
import type { IpcResult, RemoteDesktopStatus } from '@showtrak/protocol/client';
import { BindChoice, RenderChoice } from './lib/choice';
import { byId, onOnly, setNotice, setText, setTone } from './lib/dom';
import { GetRemoteDesktopModel } from './lib/remote-desktop-model';
import { BindSetup, NoteSetupStatus, ResumeSetup, StartSetup } from './remote-desktop-setup';

let State: RemoteDesktopStatus | null = null;
// The last thing that went wrong with a button of this section.
let Failure: string | null = null;

/** Show or hide a label and the value beside it. */
function ShowRow(Id: string, Shown: boolean): void {
  for (const Part of [byId(`${Id}_LABEL`), byId(Id)]) {
    if (Part) Part.hidden = !Shown;
  }
}

export function RenderRemoteDesktop(Status?: RemoteDesktopStatus | null): void {
  if (Status && typeof Status === 'object') {
    State = Status;
    NoteSetupStatus(Status);
  }
  const Model = GetRemoteDesktopModel(State);
  RenderChoice('data-remote-desktop', Model.mode);
  for (const Id of ['BTN_REMOTE_DESKTOP_CONTROL', 'BTN_REMOTE_DESKTOP_VIEW']) {
    const Button = byId<HTMLButtonElement>(Id);
    if (Button) Button.disabled = !Model.supported;
  }
  setText(byId('REMOTE_DESKTOP_HINT'), Model.hint);
  setNotice(byId('REMOTE_DESKTOP_ERROR'), Failure);

  ShowRow('REMOTE_DESKTOP_ATTENTION', Model.needsAttention);
  ShowRow('REMOTE_DESKTOP_SERVICE', Model.service !== null);
  if (!Model.service) return;
  setTone(byId('REMOTE_DESKTOP_SERVICE_STATUS'), Model.service.badge.tone);
  setText(byId('REMOTE_DESKTOP_SERVICE_BADGE'), Model.service.badge.label);
  setText(byId('REMOTE_DESKTOP_SERVICE_HINT'), Model.service.hint);
  const Install = byId<HTMLButtonElement>('BTN_REMOTE_DESKTOP_SERVICE_INSTALL');
  if (Install) {
    Install.hidden = Model.service.install === null;
    Install.disabled = Model.service.busy;
    setText(Install, Model.service.install ?? '');
  }
  const Remove = byId<HTMLButtonElement>('BTN_REMOTE_DESKTOP_SERVICE_REMOVE');
  if (Remove) {
    Remove.hidden = !Model.service.showRemove;
    Remove.disabled = Model.service.busy;
  }
}

/** Do one thing, and show how things stand afterwards or why it did not work. */
async function Change(Step: () => Promise<IpcResult<unknown>>): Promise<void> {
  Failure = null;
  let Status: RemoteDesktopStatus | null = null;
  try {
    const [Err, Result] = (await Step()) || [];
    if (Err) Failure = String(Err);
    else if (Result && typeof Result === 'object') Status = Result as RemoteDesktopStatus;
  } catch (Err) {
    Failure = String((Err as Error | null)?.message || Err);
  }
  RenderRemoteDesktop(Status);
}

export function BindRemoteDesktop(): void {
  BindChoice('data-remote-desktop', async (Value) => {
    const Mode = Value === 'view' || Value === 'off' ? Value : 'control';
    if (Mode === State?.Mode) return;
    Failure = null;
    if (Mode !== 'off' && StartSetup(Mode)) {
      RenderRemoteDesktop();
      return;
    }
    await Change(() => window.API.SetRemoteDesktopMode(Mode));
  });
  BindSetup(RenderRemoteDesktop);
  onOnly(byId('BTN_REMOTE_DESKTOP_ATTENTION'), 'click', () => {
    if (State && State.Mode !== 'off') StartSetup(State.Mode);
  });
  onOnly(byId('BTN_REMOTE_DESKTOP_SERVICE_INSTALL'), 'click', () => {
    void Change(() => window.API.InstallRemoteDesktopService());
  });
  onOnly(byId('BTN_REMOTE_DESKTOP_SERVICE_REMOVE'), 'click', () => {
    void Change(() => window.API.RemoveRemoteDesktopService());
  });
  window.API.OnRemoteDesktopStatus((Status) => RenderRemoteDesktop(Status));
}

/** With the first state painted: go on with a setup this app was restarted for. */
export { ResumeSetup as ResumeRemoteDesktopSetup };
