// Starting and stopping a Windows service, by a script that is always the same:
// the service's name goes in as base64, so nothing in it is ever read as
// PowerShell. The script answers with Windows' own error numbers, which say the
// same in every language; the words for them are here.
import type { ServiceAction, ServiceStartup } from '@showtrak/protocol';
import { CouldNot, WATCH_MS, type RunAction } from './shared';

/** How long the script waits for a service to start or stop, once Windows has asked it to. */
const LIMIT_SECONDS = 300;

// Restart is done step by step rather than with Restart-Service: that one stops
// what depends on the service too, and leaves it stopped when a step fails.
//
// Answers one line: what happened, an error number, and the names of the services
// it is about besides the one that was asked for.
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$name = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('@NAME@'))
$action = '@ACTION@'
function Say($what, $code, $services) {
  $names = @($services | ForEach-Object { $_.DisplayName }) -join [char]10
  [Console]::Out.WriteLine("showtrak: $what $code " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($names)) + ' end')
  exit 0
}
function CodeOf($failure) {
  for ($e = $failure.Exception; $e; $e = $e.InnerException) {
    if ($e -is [ComponentModel.Win32Exception]) { return $e.NativeErrorCode }
    if ($e -is [TimeoutException]) { return 1053 }
  }
  return 0
}
function StateOf($service) { $service.Refresh(); return [string]$service.Status }
function WaitFor($service, $states) {
  $end = [DateTime]::UtcNow.AddSeconds(${LIMIT_SECONDS})
  while ($states -notcontains (StateOf $service)) {
    if ([DateTime]::UtcNow -gt $end) { throw (New-Object TimeoutException) }
    Start-Sleep -Milliseconds 100
  }
}
function StopIt($service) {
  if (@('Stopped', 'StopPending') -notcontains (StateOf $service)) { $service.Stop() }
  WaitFor $service @('Stopped')
}
function StartIt($service) {
  $state = StateOf $service
  if ($state -eq 'Paused') { $service.Continue() }
  elseif (@('Running', 'StartPending') -notcontains $state) { $service.Start() }
  WaitFor $service @('Running', 'Stopped')
}
try {
  Add-Type -AssemblyName System.ServiceProcess
  $service = New-Object System.ServiceProcess.ServiceController $name
  $needing = @()
  $state = StateOf $service
  if ($action -ne 'stop' -and [string]$service.StartType -eq 'Disabled') { Say 'start' 1058 }
  if ($action -eq 'stop' -or $action -eq 'restart') {
    if (@('Running', 'Paused') -contains $state -and -not $service.CanStop) { Say 'stop' 1052 }
    $needing = @($service.DependentServices | Where-Object { [string]$_.Status -ne 'Stopped' })
  }
} catch { Say 'open' (CodeOf $_) }
if ($action -eq 'stop' -and $needing.Count -gt 0) { Say 'needed' 1051 $needing }
$stopped = @()
if ($action -ne 'start') {
  $current = $null
  try {
    foreach ($other in $needing) { $current = $other; StopIt $other; $stopped = @($other) + $stopped }
    $current = $null
    StopIt $service
  } catch {
    $code = CodeOf $_
    foreach ($other in $stopped) { try { StartIt $other } catch { } }
    Say 'stop' $code $current
  }
}
if ($action -eq 'stop') { Say 'done' 0 }
try { StartIt $service } catch { Say 'start' (CodeOf $_) $stopped }
$ran = [string]$service.Status -ne 'Stopped'
$failed = @(); $code = 0
foreach ($other in $stopped) { try { StartIt $other } catch { $failed += $other; $code = CodeOf $_ } }
$end = [DateTime]::UtcNow.AddMilliseconds(${WATCH_MS})
while ((StateOf $service) -ne 'Stopped' -and [DateTime]::UtcNow -lt $end) { Start-Sleep -Milliseconds 200 }
if ((StateOf $service) -eq 'Stopped') {
  $code = 0
  try {
    $filter = "Name='" + $name.Replace('\', '\\').Replace("'", "\'") + "'"
    $info = Get-WmiObject Win32_Service -Filter $filter
    $code = $info.ExitCode
    if ($code -eq 1066) { $code = 'own' + $info.ServiceSpecificExitCode }
  } catch { }
  if (-not $ran -and $code -eq 0) { $code = 'never' }
  Say 'ended' $code
}
if ($failed.Count -gt 0) { Say 'needing' $code $failed }
Say 'done' 0
`;

/** The arguments of a powershell.exe that does it. */
export function PowerShellArguments(Name: string, Action: ServiceAction): string[] {
  const Script = SCRIPT.replace('@NAME@', Buffer.from(Name, 'utf8').toString('base64')).replace(
    '@ACTION@',
    Action
  );
  return [
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(Script.trim(), 'utf16le').toString('base64'),
  ];
}

const REASONS: Record<number, string> = {
  2: 'its program was not found',
  3: 'its program was not found',
  5: 'Windows refused access',
  1051: 'other services that are running need it',
  1052: 'it does not accept being stopped',
  // Also what Windows says of a program that ended before it had said anything.
  1053: 'it did not respond to Windows',
  1058: 'it is disabled',
  1060: 'it is no longer installed',
  1061: 'it is busy at the moment',
  1067: 'it crashed',
  1068: 'a service it needs did not start',
  1069: 'it could not sign in with its account',
  1072: 'it is being removed',
  1075: 'a service it needs is not installed',
};

const Reason = (Code: number): string =>
  REASONS[Code] ?? (Code ? `Windows error ${Code}` : 'Windows did not say why');

function WhyEnded(Code: string): string {
  if (Code === 'never') return 'it ended before it had started';
  if (Code.startsWith('own')) return `it ended with its own error ${Code.slice(3)}`;
  if (REASONS[Number(Code)]) return REASONS[Number(Code)]!;
  return Number(Code) ? `it ended with error ${Code}` : 'it ended by itself right away';
}

/** What the script answered, in words for the operator; null when it worked. */
export function ReadAnswer(
  Output: string,
  Action: ServiceAction,
  Startup: ServiceStartup | null
): string | null {
  const Match = /^showtrak: (\w+) (\w+) (\S*) end\s*$/m.exec(Output);
  if (!Match) return CouldNot(Action, 'Windows PowerShell did not answer');
  const [, What, Code, Encoded] = Match as unknown as [string, string, string, string];
  const Names = Buffer.from(Encoded, 'base64').toString('utf8').split('\n').filter(Boolean);
  const Others = Names.join(', ');
  const Why = Reason(Number(Code));
  switch (What) {
    case 'done':
      return null;
    case 'needed':
      return `It was not stopped, because running services need it: ${Others}`;
    case 'stop':
      return CouldNot(Action, Others ? `${Others}, which needs it, did not stop (${Why})` : Why);
    case 'start':
      return CouldNot(Action, Others ? `${Why}. Also stopped now: ${Others}` : Why);
    case 'needing':
      return `It was restarted, but services that need it did not start again: ${Others} (${Why})`;
    case 'ended':
      // Started by hand or by an event, to do something and end.
      if (Code === '0' && Startup === 'manual') return null;
      return `It did not stay running: ${WhyEnded(Code)}`;
    default:
      return CouldNot(Action, Why);
  }
}

export async function ControlWindowsService(
  Name: string,
  Startup: ServiceStartup | null,
  Action: ServiceAction,
  Run: RunAction
): Promise<string | null> {
  const Root = process.env.SystemRoot || 'C:\\Windows';
  const { Output } = await Run(
    `${Root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    PowerShellArguments(Name, Action)
  );
  return ReadAnswer(Output, Action, Startup);
}
