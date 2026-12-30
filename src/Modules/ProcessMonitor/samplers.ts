import { execFile } from 'child_process';
import { LowerChildPriority } from '../Utils/process-priority';
import { readFile } from 'fs/promises';

import type { RunningApplicationsCapabilities } from '@showtrak/protocol';
import type { Result } from '../../types/client';
import { CreateLogger } from '../Logger';
import { FindOnPath } from '../Utils';
import { Hosts, JsonRows, RunOneShot, RunPowerShell, type PowerShellPrelude } from '../PowerShell';
import { CreateCommandHost } from '../CommandHost';
import type { ApplicationSource } from './known';
import { LinuxProcesses, PsArguments, SourceOf, type LinuxProcess } from './linux-programs';
import { WINDOWS_WINDOW_SHIM } from './windows-shim';

const Logger = CreateLogger('ProcessMonitor');

const COMMAND_TIMEOUT_MS = 8000;
// The host answers in single-digit milliseconds once warm. A fresh host's first
// request gets a startup allowance on top (see PowerShell/host.ts), and the one
// that carries the window shim's compile gets SHIM_COMPILE_ALLOWANCE_MS more:
// holding that call to the warm deadline would time it out, kill the host, and
// recompile in the next one - forever.
const HOST_TIMEOUT_MS = 5000;
const SHIM_COMPILE_ALLOWANCE_MS = 15000;

export function execFileAsync(command: string, args: string[]): Promise<[unknown, string]> {
  return new Promise((resolve) => {
    const Child = execFile(
      command,
      args,
      {
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) return resolve([error, '']);
        return resolve([null, String(stdout || '')]);
      }
    );
    LowerChildPriority(Child);
  });
}

function splitLines(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** One windowed process, as a platform sampler saw it. */
export interface ApplicationProcess {
  Name: string;
  /**
   * The window manager's hung verdict for this process's main window: false
   * when hung. Omitted when the platform cannot tell; null when it can but could
   * not read this process this time.
   */
  Responding?: boolean | null;
  /** True when it has administrator rights this account does not have. */
  Administrator?: boolean;
  /** What to open to have it again, where that is known. */
  Source?: ApplicationSource;
}

/** Everything one sample of the platform produced. */
export interface ApplicationSample {
  Processes: ApplicationProcess[];
  /**
   * Raw name of the process owning the focused window. Undefined when the
   * platform cannot report it (Capabilities.Foreground false); null when it can,
   * but nothing is focused or the owner could not be read.
   */
  Foreground?: string | null;
  Capabilities: RunningApplicationsCapabilities;
}

const NO_CAPABILITIES: RunningApplicationsCapabilities = { Responding: false, Foreground: false };

function namesOnly(names: string[]): ApplicationProcess[] {
  return names.map((Name) => ({ Name }));
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

// Foreground applications are those owning a top-level window. MainWindowHandle
// is the same discriminator the one-shot sampler used, so switching to the
// persistent host does not change which processes are reported.
const WINDOWS_QUERY =
  'Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName } ' +
  '| Select-Object -ExpandProperty ProcessName';

const WINDOW_SHIM_BASE64 = Buffer.from(WINDOWS_WINDOW_SHIM, 'utf8').toString('base64');

/**
 * Compiles the shim into the Desktop host's session, once per powershell.exe. A
 * failing Add-Type (blocked by policy, no compiler) is not retried: the query
 * below answers without it, with `Shim` false, and the monitor reports both
 * capabilities as unavailable rather than losing the application list. The
 * source rides as base64 so the statement stays on one line (the host evaluates
 * one line per request) and no quoting rules apply to it.
 */
export const WINDOWS_WINDOW_PRELUDE: PowerShellPrelude = {
  Key: 'ShowTrak.ApplicationWindows',
  Script:
    "if (-not ('ShowTrak.ApplicationWindows' -as [type])) { " +
    `Add-Type -ErrorAction Stop -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${WINDOW_SHIM_BASE64}'))) }`,
  ExtraTimeoutMs: SHIM_COMPILE_ALLOWANCE_MS,
};

/**
 * The persistent host's query: the shim's one-pass answer, or - when the shim
 * could not be compiled - the old Get-Process pipeline, names only, with `Shim`
 * false. Everything runs inside `& { }`, so its variables die with the call
 * instead of accumulating in the long-lived session.
 */
export const WINDOWS_HOST_QUERY = [
  '& {',
  "  if ('ShowTrak.ApplicationWindows' -as [type]) { [ShowTrak.ApplicationWindows]::Query() }",
  '  else {',
  '    $rows = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName } | ForEach-Object {',
  '      [pscustomobject]@{ Name = $_.ProcessName; Responding = $null }',
  '    });',
  '    ConvertTo-Json -Compress -Depth 4 -InputObject ([pscustomobject]@{ Processes = $rows; Foreground = $null; Shim = $false })',
  '  }',
  '}',
].join(' ');

/** The process of Windows that the windows of all Store apps belong to. */
export const IsStoreHost = (Name: string): boolean => Name.toLowerCase() === 'applicationframehost';

/**
 * Parse the host query's JSON. Throws on anything that is not the expected
 * object, so a compile error or warning text is never read as "no applications".
 */
export function ParseWindowsApplications(Text: string): ApplicationSample {
  const Line = String(Text || '')
    .split(/\r?\n/)
    .map((Entry) => Entry.trim())
    .reverse()
    .find((Entry) => Entry.startsWith('{') && Entry.endsWith('}'));
  if (!Line) throw new Error('Application query returned no process list');
  const Parsed: unknown = JSON.parse(Line);
  if (!Parsed || typeof Parsed !== 'object' || Array.isArray(Parsed)) {
    throw new Error('Application query returned no process list');
  }
  const Root = Parsed as Record<string, unknown>;
  const Shim = Root.Shim === true;
  const RawRows = JsonRows(Root.Processes);
  const Processes: ApplicationProcess[] = [];
  for (const Raw of RawRows as unknown[]) {
    if (!Raw || typeof Raw !== 'object') continue;
    const Row = Raw as Record<string, unknown>;
    const Name = typeof Row.Name === 'string' ? Row.Name.trim() : '';
    if (!Name) continue;
    if (!Shim) {
      Processes.push({ Name });
      continue;
    }
    const AppId = typeof Row.AppId === 'string' ? Row.AppId : null;
    const Path = typeof Row.Path === 'string' ? Row.Path : null;
    Processes.push({
      Name,
      Responding: typeof Row.Responding === 'boolean' ? Row.Responding : null,
      ...(Row.Administrator === true ? { Administrator: true } : {}),
      ...(Path && (AppId || !IsStoreHost(Name))
        ? { Source: { Path, ...(AppId ? { AppId } : {}) } }
        : {}),
    });
  }
  if (!Shim) return { Processes, Capabilities: { ...NO_CAPABILITIES } };
  const Foreground =
    typeof Root.Foreground === 'string' && Root.Foreground.trim() ? Root.Foreground.trim() : null;
  return { Processes, Foreground, Capabilities: { Responding: true, Foreground: true } };
}

export async function collectWindowsApplications(): Promise<Result<ApplicationSample>> {
  const [hostError, stdout] = await RunPowerShell(Hosts.Desktop, WINDOWS_HOST_QUERY, {
    TimeoutMs: HOST_TIMEOUT_MS,
    Native: { Op: 'applications' },
    Prelude: WINDOWS_WINDOW_PRELUDE,
    Fallback: false,
  });
  if (!hostError && stdout !== null) {
    try {
      return [null, ParseWindowsApplications(stdout)];
    } catch (error) {
      Logger.debug('PowerShell host returned an unreadable sample', error);
    }
  }

  // The host is unavailable, wedged or answered nonsense. Unlike the other
  // samplers this one falls back even after a timeout: a failed sample is
  // reported as an empty application list, which would read as every critical
  // application having quit. The fallback lists names only - compiling the
  // window shim into a cold powershell.exe every three seconds would cost more
  // than the host it is standing in for - so hung and foreground detection
  // report themselves unavailable until the host recovers.
  Logger.debug('PowerShell host sample failed; falling back to a one-shot spawn');
  const [error, oneShot] = await RunOneShot(WINDOWS_QUERY, COMMAND_TIMEOUT_MS);
  if (error || oneShot === null) return [error || new Error('No output'), null];
  return [
    null,
    { Processes: namesOnly(splitLines(oneShot)), Capabilities: { ...NO_CAPABILITIES } },
  ];
}

// ---------------------------------------------------------------------------
// macOS
// ---------------------------------------------------------------------------

// `lsappinfo visibleProcessList` returns one line of
//   ASN:0x0-0x64d04ca-"Code": ASN:0x0-0x654b545-"GitHub_Desktop": ...
// Names in that listing have spaces replaced with underscores, so the embedded
// name is only a fallback; the real one is resolved per ASN and cached.
const ASN_PATTERN = /(ASN:0x[0-9a-f]+-0x[0-9a-f]+)-"([^"]*)"/gi;
// To the end of the line: lsappinfo prints a quote inside a value as it is.
const DISPLAY_NAME_PATTERN = /"LSDisplayName"\s*=\s*"(.*)"/i;

/**
 * ASN -> display name. An ASN is unique to one launch of one application, so a
 * cached name can never go stale: a relaunched app gets a new ASN. Entries for
 * applications that are no longer running are dropped after each sample.
 */
const displayNameCache = new Map<string, string>();
/** ASN -> its bundle, looked up along with the name; null when lsappinfo has none. */
const bundleCache = new Map<string, string | null>();
const BUNDLE_PATTERN = /"LSBundlePath"\s*=\s*"(.+)"/i;

/**
 * One `lsappinfo` kept running for the session (see ../CommandHost): it reads
 * commands from stdin, so a 3-second poll is two pipe round trips instead of two
 * process starts - 40 a minute. It ends a request's answer with an
 * "Unrecognized command: <token>" line for the token sent after the command.
 */
const LsAppInfo = CreateCommandHost('lsappinfo', {
  Command: 'lsappinfo',
  Args: ['file', '/dev/stdin'],
  Frame: (command, token) => `${command}\n${token}\n`,
});
const LSAPPINFO_HOST_TIMEOUT_MS = 2000;

/**
 * Run an lsappinfo command through the resident helper, or else as a one-shot.
 * The helper cannot report an exit status, so only an answer that has the shape
 * a successful run prints (`IsAnswer`) is taken from it; anything else - an
 * empty list, a lookup that found nothing, an error message - is asked again the
 * one-shot way, which then decides exactly as it always did.
 */
async function lsappinfo(
  args: string[],
  IsAnswer: (stdout: string) => boolean
): Promise<[unknown, string]> {
  if (!LsAppInfo.IsUnavailable()) {
    const [error, stdout] = await LsAppInfo.Run(args.join(' '), LSAPPINFO_HOST_TIMEOUT_MS);
    if (!error && stdout !== null && IsAnswer(stdout)) return [null, stdout];
  }
  return execFileAsync('lsappinfo', args);
}

const ANY_ASN = /ASN:0x[0-9a-f]+-0x[0-9a-f]+/i;

async function resolveDisplayName(asn: string, fallback: string): Promise<string> {
  const cached = displayNameCache.get(asn);
  if (cached) return cached;

  const [error, stdout] = await lsappinfo(['info', '-only', 'LSDisplayName', asn], (out) =>
    DISPLAY_NAME_PATTERN.test(out)
  );
  let resolved = fallback;
  if (!error) {
    const match = DISPLAY_NAME_PATTERN.exec(String(stdout));
    if (match && match[1] && match[1].trim()) resolved = match[1].trim();
  }
  displayNameCache.set(asn, resolved);
  return resolved;
}

async function resolveApplication(asn: string, fallback: string): Promise<ApplicationProcess> {
  const Name = (await resolveDisplayName(asn, fallback)).trim();
  let bundle = bundleCache.get(asn);
  if (bundle === undefined) {
    const [, stdout] = await lsappinfo(['info', '-only', 'bundlepath', asn], (out) =>
      BUNDLE_PATTERN.test(out)
    );
    bundle = BUNDLE_PATTERN.exec(stdout)?.[1] ?? null;
    bundleCache.set(asn, bundle);
  }
  return { Name, ...(bundle ? { Source: { Path: bundle } } : {}) };
}

/** The applications of that name in the last sample, as lsappinfo knows them. */
export function MacInstances(Name: string): string[] {
  const Key = Name.trim().toLowerCase();
  return [...bundleCache.keys()].filter(
    (asn) => displayNameCache.get(asn)?.trim().toLowerCase() === Key
  );
}

// `lsappinfo front` answers "ASN:0x0-0x491c918:" - the ASN of the frontmost
// application, in the same form visibleProcessList uses.
const FRONT_ASN_PATTERN = /(ASN:0x[0-9a-f]+-0x[0-9a-f]+)/i;

/**
 * The macOS sampler.
 *
 * This replaced an `osascript` query against System Events. That query cost
 * ~1.2 SECONDS of wall time per sample (measured; almost all of it Apple Events
 * round-trip rather than our own CPU) and required Automation permission, which
 * is what produced the monitor's `permission_denied` state. `lsappinfo` answers
 * the same question - applications with a visible presence, i.e. System Events'
 * "background only is false" - in ~4ms and needs no permission grant at all.
 *
 * The per-ASN name lookup is paid once per application launch, not once per
 * sample, so the steady-state cost of a poll is two questions: the listing and
 * `lsappinfo front`, both put to the resident lsappinfo (a millisecond, no
 * process start), or as two ~4ms one-shot calls if it is unavailable. The
 * frontmost application is named through the same cache, so it always matches
 * its entry in the list.
 *
 * macOS has no public "application not responding" API (Activity Monitor and
 * the Force Quit window use private ones), so hung detection is reported as
 * unavailable here rather than guessed.
 */
export async function collectMacApplications(): Promise<Result<ApplicationSample>> {
  const [[error, stdout], [frontError, frontStdout]] = await Promise.all([
    lsappinfo(['visibleProcessList'], (out) => ANY_ASN.test(out)),
    lsappinfo(['front'], (out) => FRONT_ASN_PATTERN.test(out)),
  ]);
  const frontMatch = frontError ? null : FRONT_ASN_PATTERN.exec(String(frontStdout));
  const frontAsn = frontMatch && frontMatch[1] ? frontMatch[1] : null;
  const capabilities: RunningApplicationsCapabilities = {
    Responding: false,
    // A failing `lsappinfo front` means this session cannot say, which is not
    // the same as "nothing is focused".
    Foreground: !frontError,
  };

  if (!error) {
    const seen = new Set<string>();
    const pending: Promise<ApplicationProcess>[] = [];
    ASN_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ASN_PATTERN.exec(String(stdout))) !== null) {
      const asn = match[1] || '';
      if (!asn || seen.has(asn)) continue;
      seen.add(asn);
      pending.push(resolveApplication(asn, match[2] || ''));
    }

    if (pending.length > 0) {
      const applications = (await Promise.all(pending)).filter(({ Name }) => Name);
      for (const asn of bundleCache.keys()) if (!seen.has(asn)) bundleCache.delete(asn);
      const foreground = await resolveForeground(frontAsn, capabilities);
      // The frontmost application is nearly always in the visible list already;
      // when it is not, keep its name too, so the next sample does not look it
      // up again.
      if (frontAsn) seen.add(frontAsn);
      // Drop names for applications that have since quit, so the cache tracks
      // what is running rather than everything ever seen this session.
      for (const asn of displayNameCache.keys()) {
        if (!seen.has(asn)) displayNameCache.delete(asn);
      }
      return [null, withForeground(applications, foreground, capabilities)];
    }
  }

  // Either lsappinfo is missing/failed, or it reported nothing at all. A live
  // desktop always has at least Finder, so an empty list means we are not seeing
  // the GUI session properly - in both cases fall back to the System Events
  // query, which is slow but authoritative (and reports its own permission
  // errors, which the caller classifies).
  Logger.debug('lsappinfo gave no usable result; falling back to System Events');
  const [fallbackError, names] = await collectMacApplicationsViaSystemEvents();
  if (fallbackError || !names) return [fallbackError, null];
  const foreground = await resolveForeground(frontAsn, capabilities);
  return [null, withForeground(namesOnly(names), foreground, capabilities)];
}

async function resolveForeground(
  frontAsn: string | null,
  capabilities: RunningApplicationsCapabilities
): Promise<string | null | undefined> {
  if (!capabilities.Foreground) return undefined;
  if (!frontAsn) return null;
  const name = (await resolveDisplayName(frontAsn, '')).trim();
  return name || null;
}

function withForeground(
  Processes: ApplicationProcess[],
  Foreground: string | null | undefined,
  Capabilities: RunningApplicationsCapabilities
): ApplicationSample {
  if (!Capabilities.Foreground || Foreground === undefined) {
    return { Processes, Capabilities: { ...Capabilities, Foreground: false } };
  }
  return { Processes, Foreground, Capabilities };
}

async function collectMacApplicationsViaSystemEvents(): Promise<Result<string[]>> {
  const script = [
    'set output to {}',
    'tell application "System Events"',
    'repeat with proc in (application processes where background only is false)',
    'set end of output to name of proc',
    'end repeat',
    'end tell',
    'set text item delimiters to linefeed',
    'return output as text',
  ].join('\n');
  const [error, stdout] = await execFileAsync('osascript', ['-e', script]);
  if (error) return [error, null];
  return [null, splitLines(stdout)];
}

// ---------------------------------------------------------------------------
// Linux
// ---------------------------------------------------------------------------

/**
 * Whether the focused window can be asked about at all, and with what. Decided
 * once per process: whether xdotool is installed and whether this is an X11
 * session do not change under a running client.
 *
 * Wayland deliberately has no "which window is focused" API for ordinary
 * clients, and xdotool under XWayland sees only X11 windows - it would report
 * nothing focused whenever a native Wayland window has focus, which reads as an
 * answer when it is not one. So a Wayland session reports the capability as
 * unavailable rather than half-working.
 */
let xdotoolPath: string | null | undefined;

export function linuxForegroundTool(env: NodeJS.ProcessEnv = process.env): string | null {
  if (xdotoolPath !== undefined) return xdotoolPath;
  const wayland =
    !!env.WAYLAND_DISPLAY || String(env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland';
  xdotoolPath = !env.DISPLAY || wayland ? null : FindOnPath('xdotool', env, 'linux');
  return xdotoolPath;
}

/**
 * The focused window's process name, read as `comm` - exactly what `ps -o comm=`
 * lists, so it matches the application's entry. Undefined when the session
 * cannot say at all; null when it can but nothing (readable) has focus.
 */
async function collectLinuxForeground(): Promise<string | null | undefined> {
  const tool = linuxForegroundTool();
  if (!tool) return undefined;
  const [error, stdout] = await execFileAsync(tool, ['getactivewindow', 'getwindowpid']);
  if (error) {
    // "Can't open display" means the X server is unreachable from here (the
    // client started outside the desktop session): that is "cannot tell", and
    // it will not get better, so stop asking.
    if (/open display/i.test(String((error as Error).message || ''))) {
      xdotoolPath = null;
      return undefined;
    }
    // Otherwise the usual cause is a focused window with no _NET_WM_PID (the
    // desktop itself, some override-redirect popups): nothing nameable.
    return null;
  }
  const pid = parseInt(String(stdout).trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const comm = (await readFile(`/proc/${pid}/comm`, 'utf8')).trim();
    return comm || null;
  } catch (_error) {
    return null;
  }
}

/** What each process was started from, by process id: looked up once, when it is first seen. */
const linuxSources = new Map<number, { Name: string; Source: ApplicationSource | undefined }>();

function withLinuxSources(Running: LinuxProcess[]): ApplicationProcess[] {
  const pids = new Set(Running.map(({ Pid }) => Pid));
  for (const pid of linuxSources.keys()) if (!pids.has(pid)) linuxSources.delete(pid);
  return Running.map((Process) => {
    const { Pid, Name } = Process;
    let known = linuxSources.get(Pid);
    // Another name is another program: one that was only just being started.
    if (known?.Name !== Name) {
      known = { Name, Source: SourceOf(Process) };
      linuxSources.set(Pid, known);
    }
    return { Name, ...(known.Source ? { Source: known.Source } : {}) };
  });
}

export async function collectLinuxApplications(): Promise<Result<ApplicationSample>> {
  const [[error, stdout], foreground] = await Promise.all([
    execFileAsync('ps', PsArguments()),
    collectLinuxForeground(),
  ]);
  if (error) return [error, null];
  const processes = withLinuxSources(LinuxProcesses(stdout));
  if (foreground === undefined) {
    return [null, { Processes: processes, Capabilities: { ...NO_CAPABILITIES } }];
  }
  return [
    null,
    {
      Processes: processes,
      Foreground: foreground,
      Capabilities: { Responding: false, Foreground: true },
    },
  ];
}

// ---------------------------------------------------------------------------

export async function collectRunningApplications(): Promise<Result<ApplicationSample>> {
  if (process.platform === 'win32') return collectWindowsApplications();
  if (process.platform === 'darwin') return collectMacApplications();
  return collectLinuxApplications();
}

/**
 * Release resident sampler state. Called when the monitor stops. The shared
 * Desktop PowerShell host is left to its idle shutdown, so a reconnect within a
 * few minutes keeps its compiled shim.
 */
export function disposeSamplers(): void {
  displayNameCache.clear();
  bundleCache.clear();
  linuxSources.clear();
  LsAppInfo.Dispose();
}

export const _internal = {
  displayNameCache,
  LsAppInfo,
  /** Test seam: forget the cached xdotool lookup. */
  resetLinuxForeground(): void {
    xdotoolPath = undefined;
  },
  linuxForegroundTool,
};
