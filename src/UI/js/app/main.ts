/* eslint-disable no-empty -- UI actions are best-effort; a failed IPC call or
   missing element must never break the rest of the render. Matches the
   convention in src/main.ts. */
/**
 * @fileoverview
 * Handles the main UI logic for the ShowTrak Client application.
 *
 * - Updates the navbar title.
 * - Listens for profile updates and updates the profile display accordingly.
 * - Handles minimize and shutdown button events.
 *
 * Plain DOM through ./lib/dom: no jQuery, no Bootstrap JavaScript.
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
  ADOPTION_BADGE_CLASSES,
  ELEVATION_BADGE_CLASSES,
  SERVER_LINK_BADGE_CLASSES,
  GetServerLinkBadgeModel,
  DEFAULT_SERVER_PORT,
  GetAdoptionBadgeModel,
  GetAppUpdateStatusText,
  GetElevationModel,
  GetManualServerModel,
  GetProcessMonitorWarningModel,
  GetProfileServerModel,
  GetServerRecoveryBannerModel,
} from './lib/status-models';
import {
  addClass,
  byId,
  isFocused,
  onOnly,
  removeClass,
  setText,
  setValue,
  toggleClass,
  valueOf,
} from './lib/dom';

let Profile: ClientProfile = {};
let UpdateChannelState: UpdateChannel = 'stable';

const UPDATE_CHANNEL_HINTS = {
  stable: 'Full releases only.',
  beta: 'Pre-releases as well: always the newest release of any kind. Switching back to Stable keeps this version until a newer full release is out.',
} as const;

function RenderUpdateChannel(): void {
  for (const Button of document.querySelectorAll<HTMLElement>('[data-update-channel]')) {
    Button.setAttribute(
      'aria-checked',
      String(Button.getAttribute('data-update-channel') === UpdateChannelState)
    );
  }
  setText(byId('UPDATE_CHANNEL_HINT'), UPDATE_CHANNEL_HINTS[UpdateChannelState]);
}

let TerminalAllowedState = true;

const TERMINAL_HINTS = {
  allowed:
    'ShowTrak Server can open a terminal on this machine, over an encrypted connection only.',
  off: 'ShowTrak Server cannot open a terminal on this machine.',
} as const;

function RenderTerminalAllowed(): void {
  for (const Button of document.querySelectorAll<HTMLElement>('[data-terminal-allowed]')) {
    Button.setAttribute(
      'aria-checked',
      String((Button.getAttribute('data-terminal-allowed') === 'true') === TerminalAllowedState)
    );
  }
  setText(byId('TERMINAL_HINT'), TERMINAL_HINTS[TerminalAllowedState ? 'allowed' : 'off']);
}

// Whether things can be run as administrator here, and the last thing that
// went wrong installing or removing the helper that allows it.
let ElevationState: ElevationStatus | null = null;
let ElevationError: string | null = null;

function RenderElevation(): void {
  const Model = GetElevationModel(ElevationState);
  const Badge = byId('ELEVATION_BADGE');
  removeClass(Badge, ELEVATION_BADGE_CLASSES);
  addClass(Badge, Model.badge.className);
  setText(Badge, Model.badge.label);
  setText(byId('ELEVATION_HINT'), Model.hint);
  const Consequence = byId('ELEVATION_CONSEQUENCE');
  toggleClass(Consequence, 'd-none', Model.consequence === null);
  setText(Consequence, Model.consequence ?? '');
  const Install = byId<HTMLButtonElement>('BTN_ELEVATION_INSTALL');
  const Remove = byId<HTMLButtonElement>('BTN_ELEVATION_REMOVE');
  toggleClass(Install, 'd-none', !Model.showInstall);
  toggleClass(Remove, 'd-none', !Model.showRemove);
  if (Install) Install.disabled = Model.busy;
  if (Remove) Remove.disabled = Model.busy;
  toggleClass(byId('ELEVATION_MANUAL'), 'd-none', Model.manualCommand === null);
  setText(byId('ELEVATION_MANUAL_COMMAND'), Model.manualCommand ?? '');
  const ErrorBox = byId('ELEVATION_ERROR');
  toggleClass(ErrorBox, 'd-none', ElevationError === null);
  setText(ErrorBox, ElevationError ?? '');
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
  } catch (error) {
    ElevationError = String(error && (error as Error).message ? (error as Error).message : error);
  }
  RenderElevation();
}
let Version = '0.0.0';
let ProcessMonitorStatusState: ProcessMonitorStatus = {
  State: 'unknown',
  Message: null,
  Platform: '',
};
let ServerRecoveryStatusState: ServerRecoveryStatus = { State: 'idle', Message: '' };
let ServerLinkStatusState: ServerLinkStatus = { Connected: false, Encrypted: false };

// Paint the profile panel.
//
// Text is set with textContent against the static structure in index.html rather
// than interpolated into markup: the UUID and endpoint come from a server payload, and
// building markup out of them made this an injection sink inside a
// context-isolated window for no benefit.
function ApplyProfile(NewProfile: ClientProfile | null | undefined): void {
  Profile = NewProfile || {};

  const AdoptionBadge = GetAdoptionBadgeModel(Profile, ServerRecoveryStatusState);
  const Badge = byId('PROFILE_ADOPTION_BADGE');
  removeClass(Badge, ADOPTION_BADGE_CLASSES);
  addClass(Badge, AdoptionBadge.className);
  setText(Badge, AdoptionBadge.label);

  const ServerModel = GetProfileServerModel(Profile);
  const ServerIP = byId('PROFILE_SERVER_IP');
  toggleClass(ServerIP, 'd-none', !ServerModel.hasServer);
  setText(ServerIP, ServerModel.ip);
  const ServerPort = byId('PROFILE_SERVER_PORT');
  toggleClass(ServerPort, 'd-none', !ServerModel.hasServer);
  setText(ServerPort, ServerModel.port);
  toggleClass(byId('PROFILE_SERVER_NONE'), 'd-none', ServerModel.hasServer);
  const LinkModel = GetServerLinkBadgeModel(Profile, ServerLinkStatusState);
  const LinkBadge = byId('PROFILE_SERVER_LINK');
  toggleClass(LinkBadge, 'd-none', !LinkModel.visible);
  removeClass(LinkBadge, SERVER_LINK_BADGE_CLASSES);
  addClass(LinkBadge, LinkModel.className);
  setText(LinkBadge, LinkModel.label);
  setText(byId('PROFILE_UUID'), ServerModel.uuid);

  RenderManualServer();
}

/** Show the update section with its status line alone: no notes, no install or later buttons. */
function ShowUpdateStatus(StatusText: string | null): void {
  removeClass(byId('UPDATE_SECTION'), 'd-none');
  addClass(byId('UPDATE_INSTALL_BTN'), 'd-none');
  addClass(byId('UPDATE_LATER_BTN'), 'd-none');
  addClass(byId('UPDATE_NOTES_WRAPPER'), 'd-none');
  setText(byId('UPDATE_CHANGELOG'), '');
  if (StatusText != null) setText(byId('UPDATE_STATUS'), StatusText);
}

function ApplyAppUpdateStatus(payload: AppUpdateStatus | null | undefined): void {
  if (!payload || typeof payload !== 'object') return;
  try {
    ShowUpdateStatus(GetAppUpdateStatusText(payload));
  } catch {}
}

/** Show `Message` under the manual server fields, or clear and hide it with null. */
function SetManualServerError(Message: string | null): void {
  const ErrorBox = byId('MANUAL_SERVER_ERROR');
  toggleClass(ErrorBox, 'd-none', Message === null);
  setText(ErrorBox, Message ?? '');
}

function RenderManualServerPortHint(): void {
  const Port = byId<HTMLInputElement>('MANUAL_SERVER_PORT');
  const Hint = byId('MANUAL_SERVER_HINT');
  if (!Port || !Hint) return;
  const isBlank = !valueOf(Port).trim();
  toggleClass(Hint, 'd-none', !isBlank);
}

function RenderProcessMonitorWarning(): void {
  const Warning = byId('PROCESS_MONITOR_WARNING');
  if (!Warning) return;
  const Model = GetProcessMonitorWarningModel(ProcessMonitorStatusState);
  toggleClass(Warning, 'd-none', !Model.visible);
  setText(Warning, Model.visible ? Model.text : '');
}

function RenderManualServer(): void {
  const Section = byId('MANUAL_SERVER_SECTION');
  const Status = byId('MANUAL_SERVER_STATUS');
  const Host = byId<HTMLInputElement>('MANUAL_SERVER_HOST');
  const Port = byId<HTMLInputElement>('MANUAL_SERVER_PORT');
  if (!Status || !Section) return;

  removeClass(Section, 'd-none');

  const Model = GetManualServerModel(Profile);
  removeClass(Status, Model.removeClass);
  addClass(Status, Model.addClass);
  setText(Status, Model.statusText);
  toggleClass(byId('BTN_MANUAL_SERVER_CLEAR'), 'd-none', !Model.isManual);
  if (!isFocused(Host)) setValue(Host, Model.host);
  if (!isFocused(Port)) setValue(Port, Model.port);
  RenderManualServerPortHint();
}

function RenderServerRecoveryStatus(): void {
  const Status = byId('SERVER_RECOVERY_STATUS');
  if (!Status) return;

  const Model = GetServerRecoveryBannerModel(ServerRecoveryStatusState);
  removeClass(Status, 'd-none alert-info alert-warning alert-success alert-danger');
  addClass(Status, Model.className);
  setText(Status, Model.text);
}

// What the main process pushes from here on: each kept and painted as it arrives.
function SubscribeToMainProcess(): void {
  window.API.OnAppUpdateStatus((payload) => {
    ApplyAppUpdateStatus(payload);
  });
  window.API.OnProcessMonitorStatus((status) => {
    ProcessMonitorStatusState = status || { State: 'unknown', Message: null, Platform: '' };
    RenderProcessMonitorWarning();
  });
  window.API.OnServerRecoveryStatus((status) => {
    ServerRecoveryStatusState = status || { State: 'idle', Message: '' };
    RenderServerRecoveryStatus();
    ApplyProfile(Profile);
  });
  window.API.OnServerLinkStatus((status) => {
    ServerLinkStatusState = status || { Connected: false, Encrypted: false };
    ApplyProfile(Profile);
  });
  window.API.OnElevationStatus((status) => {
    if (status && typeof status === 'object') ElevationState = status;
    RenderElevation();
  });
  // Pushed by the main process on every ProfileUpdated broadcast - adoption,
  // unadoption, a recovered endpoint, a manual server change. Registered here with
  // the other subscriptions rather than at module top level, so all renderer wiring
  // happens in one place.
  window.API.SetProfile(async (NewProfile) => {
    Version = await window.API.GetVersion();
    ApplyProfile(NewProfile);
  });
}

// The two settings chosen with a pair of buttons, and the administrator helper.
function BindPreferences(): void {
  RenderUpdateChannel();
  for (const Button of document.querySelectorAll<HTMLElement>('[data-update-channel]')) {
    onOnly(Button, 'click', async () => {
      const Next = Button.getAttribute('data-update-channel') === 'beta' ? 'beta' : 'stable';
      if (Next === UpdateChannelState) return;
      try {
        const [Err, Saved] = (await window.API.SetUpdateChannel(Next)) || [];
        if (!Err && Saved) UpdateChannelState = Saved;
      } catch {}
      RenderUpdateChannel();
    });
  }
  RenderTerminalAllowed();
  for (const Button of document.querySelectorAll<HTMLElement>('[data-terminal-allowed]')) {
    onOnly(Button, 'click', async () => {
      const Next = Button.getAttribute('data-terminal-allowed') === 'true';
      if (Next === TerminalAllowedState) return;
      try {
        const [Err, Saved] = (await window.API.SetTerminalAllowed(Next)) || [];
        if (!Err && typeof Saved === 'boolean') TerminalAllowedState = Saved;
      } catch {}
      RenderTerminalAllowed();
    });
  }
  RenderElevation();
  onOnly(byId('BTN_ELEVATION_INSTALL'), 'click', async () => {
    await ChangeElevation(() => window.API.InstallAdministratorHelper());
  });
  onOnly(byId('BTN_ELEVATION_REMOVE'), 'click', async () => {
    await ChangeElevation(() => window.API.RemoveAdministratorHelper());
  });
}

function BindUpdater(): void {
  onOnly(byId('BTN_CHECK_UPDATES'), 'click', async () => {
    // Said before asking, not after: the answer (an error, "no updates") can be
    // pushed before the request itself returns, and must not be painted over.
    ShowUpdateStatus('Checking for updates…');
    try {
      await window.API.CheckForAppUpdates();
    } catch {}
  });
  onOnly(byId('UPDATE_INSTALL_BTN'), 'click', async () => {
    try {
      await window.API.InstallAppUpdate();
    } catch {}
  });
  onOnly(byId('UPDATE_LATER_BTN'), 'click', async () => {
    addClass(byId('UPDATE_SECTION'), 'd-none');
  });
}

// Pointing the client at a server by hand.
function BindManualServer(): void {
  onOnly(byId('MANUAL_SERVER_PORT'), 'input', () => {
    RenderManualServerPortHint();
  });

  onOnly(byId('BTN_MANUAL_SERVER_SAVE'), 'click', async () => {
    const host = valueOf(byId<HTMLInputElement>('MANUAL_SERVER_HOST')).trim();
    const portRaw = valueOf(byId<HTMLInputElement>('MANUAL_SERVER_PORT')).trim();
    const port = portRaw ? Number(portRaw) : DEFAULT_SERVER_PORT;
    SetManualServerError(null);
    if (!host) {
      SetManualServerError('Enter the server IP address or hostname.');
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      SetManualServerError('Enter a valid port between 1 and 65535.');
      return;
    }
    try {
      const [err] = (await window.API.SetManualServer(host, port)) || [];
      if (err) SetManualServerError(String(err));
    } catch (error) {
      SetManualServerError(
        String(error && (error as Error).message ? (error as Error).message : error)
      );
    }
  });

  onOnly(byId('BTN_MANUAL_SERVER_CLEAR'), 'click', async () => {
    try {
      SetManualServerError(null);
      setValue(byId<HTMLInputElement>('MANUAL_SERVER_PORT'), DEFAULT_SERVER_PORT);
      RenderManualServerPortHint();
      await window.API.ClearManualServer();
    } catch (error) {
      console.error('Failed to clear manual server:', error);
    }
  });
}

// Minimise, quit and the factory reset.
function BindWindowButtons(): void {
  onOnly(byId('BTN_MINIMIZE'), 'click', async () => {
    window.API.Minimise();
  });

  onOnly(byId('BTN_SHUTDOWN'), 'click', async () => {
    window.API.Shutdown();
  });

  onOnly(byId('BTN_FACTORY_RESET'), 'click', async () => {
    const confirmed = window.confirm(
      'Factory reset ShowTrak Client? This clears adoption status and local client configuration.'
    );
    if (!confirmed) return;

    try {
      await window.API.ResetClientFactoryDefaults();
    } catch (error) {
      console.error('Factory reset failed:', error);
    }
  });
}

async function Main(): Promise<void> {
  SubscribeToMainProcess();

  const [LoadedErr, LoadedSnapshot] = (await window.API.Loaded()) || [];
  if (!LoadedErr && LoadedSnapshot && typeof LoadedSnapshot === 'object') {
    ServerLinkStatusState = LoadedSnapshot.ServerLinkStatus || {
      Connected: false,
      Encrypted: false,
    };
    if (LoadedSnapshot.Profile) {
      ApplyProfile(LoadedSnapshot.Profile);
    }
    ProcessMonitorStatusState = LoadedSnapshot.ProcessMonitorStatus || {
      State: 'unknown',
      Message: null,
      Platform: '',
    };
    ServerRecoveryStatusState = LoadedSnapshot.ServerRecoveryStatus || {
      State: 'idle',
      Message: '',
    };
    ApplyAppUpdateStatus(LoadedSnapshot.AppUpdateStatus || null);
    UpdateChannelState = LoadedSnapshot.UpdateChannel === 'beta' ? 'beta' : 'stable';
    TerminalAllowedState = LoadedSnapshot.TerminalAllowed !== false;
    ElevationState = LoadedSnapshot.Elevation || null;
  }
  Version = await window.API.GetVersion();
  setText(byId('APPLICATION_NAVBAR_TITLE'), `ShowTrak Client v${Version}`);
  RenderProcessMonitorWarning();
  RenderServerRecoveryStatus();
  RenderManualServer();
  BindPreferences();
  BindUpdater();
  BindManualServer();
  BindWindowButtons();
}

Main();
