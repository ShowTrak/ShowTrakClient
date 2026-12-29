// What the guided setup of Remote Desktop says at each step: plain functions,
// tested without a DOM (see ./status-models). ../remote-desktop-setup runs it.
//
// macOS renames and rebuilds these pages of System Settings, so what to look for
// goes by its version.
import type {
  RemoteDesktopSetup,
  RemoteDesktopSetupStep,
  RemoteDesktopStatus,
} from '@showtrak/protocol/client';

/** What the drawing beside the instructions shows. */
export type Drawing = 'switch' | 'add' | 'prompt';

export interface StepModel {
  /** Which step of how many. Empty when there is only one. */
  progress: string;
  title: string;
  /** All there is to do, in one sentence. */
  text: string;
  /** What to do once the button was clicked, where that is something else. */
  after: string | null;
  /** Both only shown when it takes a while. */
  notListed: string | null;
  alreadyOn: string | null;
  drawing: Drawing;
  /** The name of the page or window drawn. */
  drawingTitle: string;
  action: string;
}

/** A version such as 27.3.1 as one number to compare, 2703. An unknown one is the newest. */
function VersionNumber(Version: string | null | undefined): number {
  const [Major, Minor = 0] = String(Version ?? '')
    .split('.')
    .map(Number);
  return Major ? Major * 100 + (Minor || 0) : Infinity;
}

type StepText = Omit<StepModel, 'progress'>;

const NOT_LISTED = 'Not in the list? Add it with +.';
export const OPEN = 'Open System Settings';

function ScreenStep(Version: number): StepText {
  return {
    title: 'Allow screen recording',
    text: 'Turn on ShowTrak Client in System Settings.',
    // macOS asks first, and its own button opens the page.
    after: `Click ${OPEN} in the message from macOS, then turn on ShowTrak Client.`,
    notListed: NOT_LISTED,
    alreadyOn: 'Already on?',
    drawing: 'switch',
    drawingTitle: Version >= 1400 ? 'Screen & System Audio Recording' : 'Screen Recording',
    action: 'Continue',
  };
}

function ControlStep(Version: number): StepText {
  const Shared = { title: 'Allow mouse and keyboard control', after: null, action: OPEN };
  if (Version >= 2703) {
    return {
      ...Shared,
      text: 'Add ShowTrak Client with +, then choose Bypass System Protections.',
      notListed: null,
      alreadyOn: 'Already there? Remove it with -, then restart.',
      drawing: 'add',
      drawingTitle: 'System & App Protection Override',
    };
  }
  return {
    ...Shared,
    text: 'Turn on ShowTrak Client in System Settings.',
    notListed: NOT_LISTED,
    alreadyOn: 'Already on? Remove it with -, then restart.',
    drawing: 'switch',
    drawingTitle: Version >= 2700 ? 'Device Control and Data Access' : 'Accessibility',
  };
}

function ServiceStep(Update: boolean): StepText {
  const Action = Update ? 'Update Service' : 'Install Service';
  return {
    title: `${Update ? 'Update' : 'Install'} the desktop service`,
    text: 'Needed for the lock screen, administrator prompts and programs run as administrator.',
    after: null,
    notListed: null,
    alreadyOn: null,
    drawing: 'prompt',
    drawingTitle: 'User Account Control',
    action: Action,
  };
}

export function GetStepModel(
  Step: RemoteDesktopSetupStep,
  Setup: RemoteDesktopSetup,
  Status: RemoteDesktopStatus
): StepModel {
  const Version = VersionNumber(Status.MacVersion);
  const Text =
    Step === 'service'
      ? ServiceStep(Status.Service?.State === 'update-needed')
      : Step === 'accessibility'
        ? ControlStep(Version)
        : ScreenStep(Version);
  const Count = Setup.Steps.length;
  const Progress = Count > 1 ? `Step ${Setup.Steps.indexOf(Step) + 1} of ${Count}` : '';
  return { ...Text, progress: Progress };
}

/** What turning it on takes on this machine as it is now. Nothing: it is just turned on. */
export function PlanSetup(
  Mode: RemoteDesktopSetup['Mode'],
  Status: RemoteDesktopStatus
): RemoteDesktopSetup {
  // The service is offered once, when Remote Desktop is turned on. After that it
  // has its own row on the Access tab.
  const Steps = Status.Missing[Mode].filter((Step) => Step !== 'service' || Status.Mode === 'off');
  return { Mode, Steps };
}

/** The first step still to do. One that was undone meanwhile comes back. */
export function NextStep(
  Setup: RemoteDesktopSetup,
  Status: RemoteDesktopStatus,
  Skipped: boolean
): RemoteDesktopSetupStep | null {
  const Missing = Status.Missing[Setup.Mode].filter((Step) => Step !== 'service');
  // A permission taken away during the setup is asked for even if it was there at first.
  if (Missing[0]) return Missing[0];
  const Service = Status.Missing[Setup.Mode].includes('service') && Setup.Steps.includes('service');
  return Service && !Skipped ? 'service' : null;
}

/** Put a step that was not planned in its place, so that it can be counted. */
export function WithStep(
  Setup: RemoteDesktopSetup,
  Step: RemoteDesktopSetupStep
): RemoteDesktopSetup {
  if (Setup.Steps.includes(Step)) return Setup;
  const Steps = Step === 'screen-recording' ? [Step, ...Setup.Steps] : [...Setup.Steps, Step];
  return { ...Setup, Steps };
}

export interface OutcomeModel {
  title: string;
  text: string;
  note: string | null;
}

export const CHECKING: OutcomeModel = {
  title: 'Checking that it works',
  text: 'If macOS asks, click Allow.',
  note: null,
};

/** Everything was approved, and still it cannot be turned on. */
export function GetBlockedModel(Mac: boolean): OutcomeModel {
  return {
    title: 'Remote Desktop does not work yet',
    text: Mac ? 'Restart ShowTrak Client and try again.' : 'It could not be turned on.',
    note: Mac ? 'Still the same? Remove it from the list with -, and add it again with +.' : null,
  };
}

export function GetDoneModel(
  Mode: RemoteDesktopSetup['Mode'],
  Status: RemoteDesktopStatus
): OutcomeModel {
  const NoService = Status.Service !== null && Status.Service.State !== 'installed';
  return {
    title: 'Remote Desktop is on',
    text:
      Mode === 'view'
        ? 'ShowTrak Server can see this screen.'
        : 'ShowTrak Server can see and control this screen.',
    note: NoService
      ? 'The lock screen and administrator prompts will not work without the desktop service.'
      : null,
  };
}
