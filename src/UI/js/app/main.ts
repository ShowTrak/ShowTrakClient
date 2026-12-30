/* eslint-disable no-empty -- UI actions are best-effort; a failed IPC call or
   missing element must never break the rest of the render. Matches the
   convention in src/main.ts. */
/**
 * @fileoverview
 * The Configure window: what this client is connected to, what the server may do
 * on this machine, its updates, and the factory reset.
 *
 * What to show for a state is decided in ./lib/status-models (plain functions,
 * tested without a DOM); this file keeps the last state the main process pushed
 * and paints it. Everything is painted as text or an attribute, never as markup:
 * the client ID and the server's address come from a server payload.
 *
 * Plain DOM through ./lib/dom: no jQuery, no Bootstrap.
 */
import type {
  AppUpdateStatus,
  ClientProfile,
  ElevationStatus,
  ProcessMonitorStatus,
  ServerLinkStatus,
  ServerRecoveryStatus,
  UpdateChannel,
} from '@showtrak/protocol/client';
import {
  GetAdoptionBadgeModel,
  GetAppUpdatePercent,
  GetAppUpdateStatusText,
  GetElevationModel,
  GetManualServerModel,
  GetProcessMonitorWarningModel,
  GetProfileServerModel,
  GetServerLinkText,
  GetServerStatusMessage,
  ReadManualServerEntry,
} from './lib/status-models';
import { byId, onOnly, setNotice, setText, setTone, setValue, valueOf } from './lib/dom';
import { BindChoice, RenderChoice } from './lib/choice';
import { BindTabs } from './lib/tabs';
import { BindNetworkUsage } from './network-tab';
import {
  BindRemoteDesktop,
  RenderRemoteDesktop,
  ResumeRemoteDesktopSetup,
} from './remote-desktop-access';

const UNKNOWN_MONITOR_STATUS: ProcessMonitorStatus = {
  State: 'unknown',
  Message: null,
  Platform: '',
};
const IDLE_RECOVERY_STATUS: ServerRecoveryStatus = { State: 'idle', Message: '' };
const NO_LINK: ServerLinkStatus = { Connected: false, Encrypted: false };

let Profile: ClientProfile = {};
let ServerRecoveryStatusState: ServerRecoveryStatus = IDLE_RECOVERY_STATUS;
let ServerLinkStatusState: ServerLinkStatus = NO_LINK;

/** What went wrong, as text to show, from an error or whatever else was thrown. */
function Reason(Err: unknown): string {
  return String(Err && (Err as Error).message ? (Err as Error).message : Err);
}

// ---- Connection ---------------------------------------------------------------

function RenderConnection(): void {
  const Status = GetAdoptionBadgeModel(Profile, ServerRecoveryStatusState);
  setTone(byId('PROFILE_STATUS'), Status.tone);
  setTone(byId('TAB_CONNECTION_DOT'), Status.tone);
  setText(byId('PROFILE_ADOPTION_BADGE'), Status.label);
  setNotice(
    byId('SERVER_RECOVERY_STATUS'),
    GetServerStatusMessage(Profile, ServerRecoveryStatusState)
  );

  const Server = GetProfileServerModel(Profile);
  setText(byId('PROFILE_SERVER'), Server.server);
  setText(byId('PROFILE_UUID'), Server.uuid);
  setText(byId('PROFILE_SERVER_LINK'), GetServerLinkText(Profile, ServerLinkStatusState));

  RenderManualServer();
}

function RenderProcessMonitorWarning(Status: ProcessMonitorStatus): void {
  const Model = GetProcessMonitorWarningModel(Status);
  setNotice(byId('PROCESS_MONITOR_WARNING'), Model.visible ? Model.text : null);
}

// Manual was chosen in this window, but no address has been saved yet.
let ManualChosen = false;
// The Address fields hold something typed here. Until it is saved they are the
// operator's: a status arriving from the main process must not overwrite them,
// and while the server is away one arrives every few seconds.
let AddressEdited = false;
// An address is being saved or cleared, which restarts the service.
let ManualServerBusy = false;

const SERVER_MODE_HINTS = {
  automatic: 'Looks for ShowTrak Server on this network.',
  manual: 'For a server on another network or VLAN.',
} as const;

function RenderManualServer(): void {
  const Model = GetManualServerModel(Profile);
  const Mode = Model.isManual || ManualChosen ? 'manual' : 'automatic';
  RenderChoice('data-server-mode', Mode);
  setText(byId('MANUAL_SERVER_MODE_HINT'), SERVER_MODE_HINTS[Mode]);
  for (const Id of ['MANUAL_SERVER_ADDRESS_LABEL', 'MANUAL_SERVER_ADDRESS']) {
    const Row = byId(Id);
    if (Row) Row.hidden = Mode !== 'manual';
  }

  const Host = byId<HTMLInputElement>('MANUAL_SERVER_HOST');
  const Port = byId<HTMLInputElement>('MANUAL_SERVER_PORT');
  if (!AddressEdited) {
    setValue(Host, Model.host);
    setValue(Port, Model.isManual ? Model.port : '');
  }
  // Nothing to save when the fields already say what is in force.
  const Entry = ReadManualServerEntry(valueOf(Host), valueOf(Port));
  const Saved =
    Model.isManual && Entry.ok && Entry.host === Model.host && Entry.port === Model.port;
  const Save = byId<HTMLButtonElement>('BTN_MANUAL_SERVER_SAVE');
  if (Save) Save.disabled = Saved || ManualServerBusy;
}

function SetManualServerError(Message: string | null): void {
  setNotice(byId('MANUAL_SERVER_ERROR'), Message);
}

/** Save or clear the address by hand, and show why if that did not work. */
async function ChangeManualServer(
  Step: () => ReturnType<typeof window.API.ClearManualServer>
): Promise<boolean> {
  ManualServerBusy = true;
  RenderManualServer();
  let Failure: string | null = null;
  try {
    const [Err] = (await Step()) || [];
    if (Err) Failure = String(Err);
  } catch (Err) {
    Failure = Reason(Err);
  }
  ManualServerBusy = false;
  SetManualServerError(Failure);
  return Failure === null;
}

async function ChooseServerMode(Mode: string): Promise<void> {
  if (ManualServerBusy) return;
  SetManualServerError(null);
  if (Mode === 'manual') {
    ManualChosen = true;
    RenderManualServer();
    byId('MANUAL_SERVER_HOST')?.focus();
    return;
  }
  if (GetManualServerModel(Profile).isManual) {
    // The address stays in its field, so choosing Manual again offers it back.
    AddressEdited = true;
    if (!(await ChangeManualServer(() => window.API.ClearManualServer()))) {
      RenderManualServer();
      return;
    }
  }
  ManualChosen = false;
  RenderManualServer();
}

async function SaveManualServer(): Promise<void> {
  if (ManualServerBusy) return;
  const Entry = ReadManualServerEntry(
    valueOf(byId<HTMLInputElement>('MANUAL_SERVER_HOST')),
    valueOf(byId<HTMLInputElement>('MANUAL_SERVER_PORT'))
  );
  if (!Entry.ok) {
    SetManualServerError(Entry.error);
    return;
  }
  if (await ChangeManualServer(() => window.API.SetManualServer(Entry.host, Entry.port))) {
    AddressEdited = false;
    ManualChosen = false;
  }
  RenderManualServer();
}

function BindManualServer(): void {
  BindChoice('data-server-mode', ChooseServerMode);
  for (const Id of ['MANUAL_SERVER_HOST', 'MANUAL_SERVER_PORT']) {
    onOnly(byId(Id), 'input', () => {
      AddressEdited = true;
      SetManualServerError(null);
      RenderManualServer();
    });
  }
  // A form, so Enter in either field saves.
  onOnly(byId('MANUAL_SERVER_FORM'), 'submit', (Event) => {
    Event.preventDefault();
    void SaveManualServer();
  });
}

// ---- Access -------------------------------------------------------------------

let TerminalAllowedState = true;

const TERMINAL_HINTS = {
  allowed:
    'ShowTrak Server can open a terminal on this machine, over an encrypted connection only.',
  off: 'ShowTrak Server cannot open a terminal on this machine.',
} as const;

function RenderTerminalAllowed(): void {
  RenderChoice('data-terminal-allowed', String(TerminalAllowedState));
  setText(byId('TERMINAL_HINT'), TERMINAL_HINTS[TerminalAllowedState ? 'allowed' : 'off']);
}

let FilesAllowedState = true;

const FILES_HINTS = {
  allowed:
    'ShowTrak Server can browse, change, send and fetch the files on this machine, over an encrypted connection only.',
  off: 'ShowTrak Server cannot reach the files on this machine.',
} as const;

function RenderFilesAllowed(): void {
  RenderChoice('data-files-allowed', String(FilesAllowedState));
  setText(byId('FILE_MANAGEMENT_HINT'), FILES_HINTS[FilesAllowedState ? 'allowed' : 'off']);
}

// Whether things can be run as administrator here, and the last thing that
// went wrong installing or removing the helper that allows it.
let ElevationState: ElevationStatus | null = null;
let ElevationError: string | null = null;

function RenderElevation(): void {
  const Model = GetElevationModel(ElevationState);
  setTone(byId('ELEVATION_STATUS'), Model.badge.tone);
  setText(byId('ELEVATION_BADGE'), Model.badge.label);
  setText(byId('ELEVATION_HINT'), Model.hint);
  setNotice(byId('ELEVATION_CONSEQUENCE'), Model.consequence);
  const Install = byId<HTMLButtonElement>('BTN_ELEVATION_INSTALL');
  const Remove = byId<HTMLButtonElement>('BTN_ELEVATION_REMOVE');
  if (Install) {
    Install.hidden = !Model.showInstall;
    Install.disabled = Model.busy;
  }
  if (Remove) {
    Remove.hidden = !Model.showRemove;
    Remove.disabled = Model.busy;
  }
  const Manual = byId('ELEVATION_MANUAL');
  if (Manual) Manual.hidden = Model.manualCommand === null;
  setText(byId('ELEVATION_MANUAL_COMMAND'), Model.manualCommand ?? '');
  setNotice(byId('ELEVATION_ERROR'), ElevationError);
}

/** Install or remove the helper, and show how things stand afterwards. */
async function ChangeElevation(
  Step: () => ReturnType<typeof window.API.InstallAdministratorHelper>
): Promise<void> {
  ElevationError = null;
  RenderElevation();
  try {
    const [Err, Status] = (await Step()) || [];
    if (Err) ElevationError = String(Err);
    else if (Status) ElevationState = Status;
  } catch (Err) {
    ElevationError = Reason(Err);
  }
  RenderElevation();
}

function BindAccess(): void {
  BindChoice('data-terminal-allowed', async (Value) => {
    const Next = Value === 'true';
    if (Next === TerminalAllowedState) return;
    try {
      const [Err, Saved] = (await window.API.SetTerminalAllowed(Next)) || [];
      if (!Err && typeof Saved === 'boolean') TerminalAllowedState = Saved;
    } catch {}
    RenderTerminalAllowed();
  });
  BindChoice('data-files-allowed', async (Value) => {
    const Next = Value === 'true';
    if (Next === FilesAllowedState) return;
    try {
      const [Err, Saved] = (await window.API.SetFileManagementAllowed(Next)) || [];
      if (!Err && typeof Saved === 'boolean') FilesAllowedState = Saved;
    } catch {}
    RenderFilesAllowed();
  });
  onOnly(byId('BTN_ELEVATION_INSTALL'), 'click', () => {
    void ChangeElevation(() => window.API.InstallAdministratorHelper());
  });
  onOnly(byId('BTN_ELEVATION_REMOVE'), 'click', () => {
    void ChangeElevation(() => window.API.RemoveAdministratorHelper());
  });
}

// ---- Updates ------------------------------------------------------------------

let UpdateChannelState: UpdateChannel = 'stable';

const UPDATE_CHANNEL_HINTS = {
  stable: 'Full releases only.',
  beta: 'Pre-releases as well: always the newest release of any kind. Switching back to Stable keeps this version until a newer full release is out.',
} as const;

function RenderUpdateChannel(): void {
  RenderChoice('data-update-channel', UpdateChannelState);
  setText(byId('UPDATE_CHANNEL_HINT'), UPDATE_CHANNEL_HINTS[UpdateChannelState]);
}

function RenderAppUpdateStatus(Status: AppUpdateStatus | null | undefined): void {
  const Text = GetAppUpdateStatusText(Status);
  if (Text === null) return;
  setText(byId('UPDATE_STATUS'), Text);
  const Percent = GetAppUpdatePercent(Status);
  const Bar = byId<HTMLProgressElement>('UPDATE_PROGRESS');
  if (!Bar) return;
  Bar.hidden = Percent === null;
  Bar.value = Percent ?? 0;
}

function BindUpdates(): void {
  BindChoice('data-update-channel', async (Value) => {
    const Next = Value === 'beta' ? 'beta' : 'stable';
    if (Next === UpdateChannelState) return;
    try {
      const [Err, Saved] = (await window.API.SetUpdateChannel(Next)) || [];
      if (!Err && Saved) UpdateChannelState = Saved;
    } catch {}
    RenderUpdateChannel();
  });
  onOnly(byId('BTN_CHECK_UPDATES'), 'click', async () => {
    // Said before asking, not after: the answer (an error, "no updates") can be
    // pushed before the request itself returns, and must not be painted over.
    RenderAppUpdateStatus({ state: 'checking' });
    try {
      await window.API.CheckForAppUpdates();
    } catch {}
  });
}

// ---- About and the footer -----------------------------------------------------

// Asked first: one stray click would otherwise take this machine off the show.
// The dialog opens with Cancel focused, so Enter does not stop it either.
function BindStopService(): void {
  const Dialog = byId<HTMLDialogElement>('STOP_SERVICE_DIALOG');
  if (!Dialog) return;
  onOnly(byId('BTN_SHUTDOWN'), 'click', () => Dialog.showModal());
  onOnly(byId('BTN_STOP_SERVICE_CANCEL'), 'click', () => Dialog.close());
  onOnly(byId('BTN_STOP_SERVICE_CONFIRM'), 'click', () => {
    void window.API.Shutdown();
  });
}

function BindFactoryReset(): void {
  const Dialog = byId<HTMLDialogElement>('FACTORY_RESET_DIALOG');
  const Confirm = byId<HTMLButtonElement>('BTN_FACTORY_RESET_CONFIRM');
  if (!Dialog || !Confirm) return;
  onOnly(byId('BTN_FACTORY_RESET'), 'click', () => {
    setNotice(byId('FACTORY_RESET_ERROR'), null);
    Dialog.showModal();
  });
  onOnly(byId('BTN_FACTORY_RESET_CANCEL'), 'click', () => Dialog.close());
  onOnly(Confirm, 'click', async () => {
    Confirm.disabled = true;
    let Failure: string | null = null;
    try {
      const [Err] = (await window.API.ResetClientFactoryDefaults()) || [];
      if (Err) Failure = String(Err);
    } catch (Err) {
      Failure = Reason(Err);
    }
    Confirm.disabled = false;
    if (Failure !== null) {
      setNotice(byId('FACTORY_RESET_ERROR'), `The reset did not finish: ${Failure}`);
      return;
    }
    Dialog.close();
    // The address and the preferences went with the profile. Only the profile
    // itself and Remote Desktop are pushed, so the rest is put back here.
    ManualChosen = false;
    AddressEdited = false;
    RenderManualServer();
    UpdateChannelState = 'stable';
    TerminalAllowedState = true;
    FilesAllowedState = true;
    RenderUpdateChannel();
    RenderTerminalAllowed();
    RenderFilesAllowed();
  });
}

function RenderVersion(Version: string): void {
  setText(byId('FOOTER_VERSION'), `Version ${Version}`);
  setText(byId('ABOUT_VERSION'), Version);
  setText(byId('UPDATE_VERSION'), Version);
}

// ---- The main process ---------------------------------------------------------

// What the main process pushes from here on: each kept and painted as it arrives.
function SubscribeToMainProcess(): void {
  window.API.OnAppUpdateStatus((Status) => RenderAppUpdateStatus(Status));
  window.API.OnProcessMonitorStatus((Status) => {
    RenderProcessMonitorWarning(Status || UNKNOWN_MONITOR_STATUS);
  });
  window.API.OnServerRecoveryStatus((Status) => {
    ServerRecoveryStatusState = Status || IDLE_RECOVERY_STATUS;
    RenderConnection();
  });
  window.API.OnServerLinkStatus((Status) => {
    ServerLinkStatusState = Status || NO_LINK;
    RenderConnection();
  });
  window.API.OnElevationStatus((Status) => {
    if (Status && typeof Status === 'object') ElevationState = Status;
    RenderElevation();
  });
  // Every ProfileUpdated broadcast: adoption, unadoption, a recovered endpoint,
  // a manual server change.
  window.API.SetProfile((NewProfile) => {
    Profile = NewProfile || {};
    RenderConnection();
  });
}

async function LoadFirstFrame(): Promise<void> {
  const [Err, Snapshot] = (await window.API.Loaded()) || [];
  if (!Err && Snapshot && typeof Snapshot === 'object') {
    Profile = Snapshot.Profile || {};
    ServerLinkStatusState = Snapshot.ServerLinkStatus || NO_LINK;
    ServerRecoveryStatusState = Snapshot.ServerRecoveryStatus || IDLE_RECOVERY_STATUS;
    UpdateChannelState = Snapshot.UpdateChannel === 'beta' ? 'beta' : 'stable';
    TerminalAllowedState = Snapshot.TerminalAllowed !== false;
    FilesAllowedState = Snapshot.FileManagementAllowed !== false;
    ElevationState = Snapshot.Elevation || null;
    RenderProcessMonitorWarning(Snapshot.ProcessMonitorStatus || UNKNOWN_MONITOR_STATUS);
    RenderAppUpdateStatus(Snapshot.AppUpdateStatus);
  }
  RenderConnection();
  RenderTerminalAllowed();
  RenderFilesAllowed();
  RenderRemoteDesktop(Err ? null : Snapshot?.RemoteDesktop);
  RenderElevation();
  RenderUpdateChannel();
  RenderVersion(await window.API.GetVersion());
  ResumeRemoteDesktopSetup();
}

async function Main(): Promise<void> {
  // The system draws its window buttons on the left there, and the title moves.
  if (navigator.userAgent.includes('Macintosh')) document.documentElement.classList.add('is-mac');
  SubscribeToMainProcess();
  BindTabs();
  BindManualServer();
  BindNetworkUsage();
  BindAccess();
  BindRemoteDesktop();
  BindUpdates();
  BindFactoryReset();
  BindStopService();
  await LoadFirstFrame();
}

void Main();
