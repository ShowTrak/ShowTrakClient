// Reboot-stable display identity resolution.
//
// Electron's `display.id` is a runtime handle that is NOT stable across
// reboots. To give each physical monitor a durable identity we read the panel's
// EDID (or the OS's already-parsed EDID data) per platform and derive a
// fingerprint from manufacturer + product code + serial number.
//
// Everything here is BEST-EFFORT and FAIL-SOFT: any resolver may return an
// empty list (permissions, missing tools, unusual hardware) and the caller
// falls back to a session-scoped id. Resolvers are also injectable so the
// matching logic can be unit-tested without touching the real OS.

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { LowerChildPriority } from '../Utils/process-priority';

import { Hosts, RunPowerShell } from '../PowerShell';
import { IsArray, IsRecord } from '@showtrak/protocol/common';
import { parseEdid, fingerprintFromEdid } from './edid';
import { GetWindowsLayout, MonitorKey, type MonitorPosition } from './windows-layout';

/** A physical monitor as reported by one of the per-platform resolvers. */
export interface DisplayIdentity {
  Fingerprint: string | null;
  Manufacturer: string | null;
  Product: string | number | null;
  Name: string | null;
  Serial: string | null;
  /** Stable-per-physical-port key (Linux connector / Windows instance path). */
  ConnectorKey: string | null;
  Width: number | null;
  Height: number | null;
  Primary: boolean;
  /**
   * Where it is on the desktop, in pixels (Windows). Null for a monitor that is
   * not in use; left out when that could not be told.
   */
  Position?: MonitorPosition | null;
}

/** The subset of an Electron display the matcher correlates against. */
export interface MatchableDisplay {
  SessionID: string;
  Width?: number | string | null;
  Height?: number | string | null;
  ScaleFactor?: number | null;
  Primary?: boolean;
}

function runCommand(
  command: string,
  args: string[],
  { timeout = 8000 }: { timeout?: number } = {}
): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const Child = execFile(
        command,
        args,
        { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        (error, stdout) => {
          if (error) return resolve(null);
          resolve(typeof stdout === 'string' ? stdout : String(stdout));
        }
      );
      LowerChildPriority(Child);
    } catch (_error) {
      resolve(null);
    }
  });
}

// ---------------------------------------------------------------------------
// Linux: /sys/class/drm/<card>-<connector>/edid + connector name + native mode
// ---------------------------------------------------------------------------
async function getLinuxIdentities(): Promise<DisplayIdentity[]> {
  const base = '/sys/class/drm';
  let entries: string[];
  try {
    entries = fs.readdirSync(base);
  } catch (_error) {
    return [];
  }

  const identities: DisplayIdentity[] = [];
  for (const entry of entries) {
    if (!entry.includes('-')) continue; // skip cardN (no connector)
    const dir = path.join(base, entry);

    let status: string;
    try {
      status = fs.readFileSync(path.join(dir, 'status'), 'utf8').trim();
    } catch (_error) {
      status = '';
    }
    if (status && status !== 'connected') continue;

    let edidBuffer: Buffer | null;
    try {
      edidBuffer = fs.readFileSync(path.join(dir, 'edid'));
    } catch (_error) {
      edidBuffer = null;
    }
    if (!edidBuffer || edidBuffer.length === 0) continue;

    const parsed = parseEdid(edidBuffer);
    // Connector (e.g. "DP-1", "HDMI-A-1", "eDP-1") is itself reasonably stable
    // per physical port, so we keep it as a secondary fallback key.
    const connector = entry.replace(/^card\d+-/, '');

    let width: number | null = null;
    let height: number | null = null;
    try {
      const modes = fs.readFileSync(path.join(dir, 'modes'), 'utf8').trim().split('\n');
      const match = modes[0] && modes[0].match(/(\d+)x(\d+)/);
      if (match) {
        width = parseInt(match[1] ?? '', 10);
        height = parseInt(match[2] ?? '', 10);
      }
    } catch (_error) {
      /* native mode is optional */
    }

    identities.push({
      Fingerprint: fingerprintFromEdid(parsed),
      Manufacturer: parsed && parsed.manufacturer ? parsed.manufacturer : null,
      Product: parsed && parsed.productCode != null ? parsed.productCode : null,
      Name: parsed && parsed.name ? parsed.name : null,
      Serial:
        parsed && (parsed.serialString || parsed.serial)
          ? String(parsed.serialString || parsed.serial)
          : null,
      ConnectorKey: `linux:${connector}`,
      Width: width,
      Height: height,
      Primary: false,
    });
  }
  return identities;
}

// ---------------------------------------------------------------------------
// macOS: system_profiler SPDisplaysDataType -json (vendor/product/serial)
// ---------------------------------------------------------------------------
function pick(obj: Record<string, unknown> | null | undefined, keys: string[]): unknown {
  for (const key of keys) {
    if (obj && obj[key] != null && obj[key] !== '') return obj[key];
  }
  return null;
}

async function getMacIdentities(): Promise<DisplayIdentity[]> {
  const stdout = await runCommand('system_profiler', ['SPDisplaysDataType', '-json']);
  if (!stdout) return [];

  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch (_error) {
    return [];
  }

  const gpus = IsRecord(json) && IsArray(json.SPDisplaysDataType) ? json.SPDisplaysDataType : [];
  const identities: DisplayIdentity[] = [];
  for (const gpu of gpus) {
    const displays = IsRecord(gpu) && IsArray(gpu.spdisplays_ndrvs) ? gpu.spdisplays_ndrvs : [];
    for (const entry of displays) {
      // Every entry yields an identity, as before; one that is not an object
      // simply has none of the fields picked below.
      const display = IsRecord(entry) ? entry : null;
      const name = pick(display, ['_name']);
      const serial = pick(display, [
        '_spdisplays_display-serial-number',
        'spdisplays_display-serial-number',
        '_spdisplays_displayserialnumber',
      ]);
      const vendor = pick(display, [
        '_spdisplays_display-vendor-id',
        'spdisplays_display-vendor-id',
      ]);
      const product = pick(display, [
        '_spdisplays_display-product-id',
        'spdisplays_display-product-id',
      ]);

      // Prefer native pixels for matching against Electron's physical size.
      const resString = pick(display, [
        '_spdisplays_pixels',
        '_spdisplays_resolution',
        'spdisplays_resolution',
      ]);
      let width: number | null = null;
      let height: number | null = null;
      const match = resString ? String(resString).match(/(\d+)\s*x\s*(\d+)/) : null;
      if (match) {
        width = parseInt(match[1] ?? '', 10);
        height = parseInt(match[2] ?? '', 10);
      }

      const isPrimary = pick(display, ['spdisplays_main']) === 'spdisplays_yes';

      let fingerprint: string | null = null;
      if (serial || (vendor && product)) {
        fingerprint = `mac:${vendor || ''}:${product || ''}:${serial || ''}`;
      }

      identities.push({
        Fingerprint: fingerprint,
        Manufacturer: vendor ? String(vendor) : null,
        Product: product != null ? (product as string | number) : null,
        Name: name != null ? String(name) : null,
        Serial: serial ? String(serial) : null,
        ConnectorKey: null,
        Width: width,
        Height: height,
        Primary: isPrimary,
      });
    }
  }
  return identities;
}

// ---------------------------------------------------------------------------
// Windows: PowerShell WmiMonitorID (manufacturer + product + serial + name)
// ---------------------------------------------------------------------------
//
// The script runs inside `& { }` so its `$ErrorActionPreference` and variables
// stay local to the call: it is evaluated in a persistent PowerShell session
// shared with every later lookup, and must not change that session's defaults.
const WINDOWS_PS_SCRIPT = [
  '& {',
  '$ErrorActionPreference = "SilentlyContinue";',
  '$ids = Get-CimInstance -Namespace root\\wmi -ClassName WmiMonitorID;',
  '$out = foreach ($m in $ids) {',
  '  $decode = { param($a) if ($a) { ($a | Where-Object { $_ -ne 0 } | ForEach-Object { [char]$_ }) -join "" } else { "" } };',
  '  [pscustomobject]@{',
  '    Manufacturer = (& $decode $m.ManufacturerName);',
  '    Name         = (& $decode $m.UserFriendlyName);',
  '    Serial       = (& $decode $m.SerialNumberID);',
  '    Product      = (& $decode $m.ProductCodeID);',
  '    Instance     = $m.InstanceName;',
  '  }',
  '};',
  '$out | ConvertTo-Json -Compress',
  '}',
].join(' ');

// The lookup used to spawn a fresh powershell.exe on every identity-cache miss -
// on connect, on every display hotplug burst and on the minute's resync once the
// 30-second cache had lapsed - paying PowerShell's ~0.5s cold start each time.
// It now runs in the shared WMI PowerShell host (see ../PowerShell), so a repeat
// lookup is a stdin write, and DisplayMonitor caches the answer until a screen
// change invalidates it.
const WINDOWS_HOST_TIMEOUT_MS = 10000;

/**
 * Run the WMI query in the shared host, falling back to a one-shot spawn when
 * the host is unavailable or died. Null when neither produced output.
 */
async function runWindowsIdentityQuery(): Promise<string | null> {
  const [error, output] = await RunPowerShell(Hosts.Wmi, WINDOWS_PS_SCRIPT, {
    TimeoutMs: WINDOWS_HOST_TIMEOUT_MS,
    Native: { Op: 'monitors' },
    FallbackTimeoutMs: 10000,
  });
  return error || output === null ? null : output;
}

/** Nothing to release: the WMI host is shared and stops itself when idle. */
export function DisposeIdentityHost(): void {}

interface WindowsMonitorRow {
  Manufacturer?: unknown;
  Name?: unknown;
  Serial?: unknown;
  Product?: unknown;
  Instance?: unknown;
}

async function getWindowsIdentities(ScreenCount = 1): Promise<DisplayIdentity[]> {
  const stdout = await runWindowsIdentityQuery();
  if (!stdout || !stdout.trim()) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim().split(/\r?\n/).pop() || '');
  } catch (_error) {
    return [];
  }
  const rows = IsArray(parsed) ? parsed : [parsed];

  const identities: DisplayIdentity[] = [];
  for (const entry of rows) {
    if (!entry) continue;
    // A row that is not an object reads as one with no fields, as it always has.
    const row: WindowsMonitorRow = IsRecord(entry) ? entry : {};
    const manufacturer = row.Manufacturer ? String(row.Manufacturer).trim() : '';
    const product = row.Product ? String(row.Product).trim() : '';
    const serial = row.Serial ? String(row.Serial).trim() : '';
    let fingerprint: string | null = null;
    if (manufacturer || product) {
      fingerprint = `edid:${manufacturer}:${product}:${serial}`;
    }
    identities.push({
      Fingerprint: fingerprint,
      Manufacturer: manufacturer || null,
      Product: product || null,
      Name: row.Name ? String(row.Name).trim() : null,
      Serial: serial || null,
      // The instance path is stable per adapter output while cabling is fixed.
      ConnectorKey: row.Instance ? `win:${String(row.Instance)}` : null,
      Width: null,
      Height: null,
      Primary: false,
    });
  }
  // One screen and one monitor belong together without asking.
  if (identities.length > 1 || (identities.length === 1 && ScreenCount > 1)) {
    const layout = await GetWindowsLayout();
    for (const identity of layout.size ? identities : []) {
      const key = MonitorKey(String(identity.ConnectorKey).replace(/^win:/, ''));
      identity.Position = layout.get(key) ?? null;
    }
  }
  return identities;
}

// Dispatch to the correct platform resolver, on a machine with `ScreenCount`
// screens. Fail-soft: never throws.
export async function GetDisplayIdentities(ScreenCount = 1): Promise<DisplayIdentity[]> {
  try {
    switch (os.platform()) {
      case 'linux':
        return await getLinuxIdentities();
      case 'darwin':
        return await getMacIdentities();
      case 'win32':
        return await getWindowsIdentities(ScreenCount);
      default:
        return [];
    }
  } catch (_error) {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Pure matcher: associate each Electron display with an OS identity.
// ---------------------------------------------------------------------------
//
// Electron gives us the live list (resolution, refresh, primary, order) but no
// hardware identity. The OS resolvers give hardware identity but imperfect
// positional data. We correlate them with a layered strategy:
//   1. Primary flag (when a resolver reports it, e.g. macOS).
//   2. Unique physical-resolution match.
//   3. Positional order for whatever remains.
// On Windows the position of each monitor is known, and that alone decides: a
// screen where no known monitor is gets no identity rather than another's.
// Ambiguous cases (identical monitors) may mis-assign; callers should treat the
// result as best-effort and rely on IsStableIdentity to know the confidence.
function physicalWidth(display: MatchableDisplay | null | undefined): number {
  const width = parseInt(String(display && display.Width), 10) || 0;
  const scale = display && display.ScaleFactor ? Number(display.ScaleFactor) : 1;
  return Math.round(width * (Number.isFinite(scale) && scale > 0 ? scale : 1));
}
function physicalHeight(display: MatchableDisplay | null | undefined): number {
  const height = parseInt(String(display && display.Height), 10) || 0;
  const scale = display && display.ScaleFactor ? Number(display.ScaleFactor) : 1;
  return Math.round(height * (Number.isFinite(scale) && scale > 0 ? scale : 1));
}

// Electron's positions went through its scale factors and back, so they can be a
// pixel or two out. No two screens start this close to each other.
const POSITION_TOLERANCE_PX = 4;

function isAt(position: MonitorPosition | null | undefined, origin: MonitorPosition): boolean {
  return (
    !!position &&
    Math.abs(position.X - origin.X) <= POSITION_TOLERANCE_PX &&
    Math.abs(position.Y - origin.Y) <= POSITION_TOLERANCE_PX
  );
}

export function matchDisplaysToIdentities(
  displays: MatchableDisplay[] | null | undefined,
  identities: DisplayIdentity[] | null | undefined,
  origins: Map<string, MonitorPosition> = new Map()
): Map<string, DisplayIdentity> {
  const result = new Map<string, DisplayIdentity>();
  if (origins.size && identities?.some((entry) => entry?.Position)) {
    for (const [SessionID, Origin] of origins) {
      const identity = identities.find((entry) => isAt(entry?.Position, Origin));
      if (identity) result.set(SessionID, identity);
    }
    return result;
  }
  const pool = (Array.isArray(identities) ? identities : []).slice();
  const remaining = (Array.isArray(displays) ? displays : []).slice();

  const take = (predicate: (entry: DisplayIdentity) => boolean): DisplayIdentity | null => {
    const index = pool.findIndex(predicate);
    if (index === -1) return null;
    return pool.splice(index, 1)[0] ?? null;
  };

  // Pass 1: primary flag.
  for (let i = remaining.length - 1; i >= 0; i -= 1) {
    const display = remaining[i];
    if (!display || !display.Primary) continue;
    const identity = take((entry) => Boolean(entry && entry.Primary));
    if (identity) {
      result.set(display.SessionID, identity);
      remaining.splice(i, 1);
    }
  }

  // Pass 2: unique physical-resolution match.
  for (let i = remaining.length - 1; i >= 0; i -= 1) {
    const display = remaining[i];
    if (!display) continue;
    const pw = physicalWidth(display);
    const ph = physicalHeight(display);
    if (!pw || !ph) continue;
    const candidates = pool.filter((entry) => entry && entry.Width === pw && entry.Height === ph);
    if (candidates.length === 1) {
      const identity = take((entry) => entry === candidates[0]);
      if (identity) {
        result.set(display.SessionID, identity);
        remaining.splice(i, 1);
      }
    }
  }

  // Pass 3: positional order for anything still unmatched.
  for (const display of remaining) {
    if (pool.length === 0) break;
    const identity = pool.shift();
    if (identity) result.set(display.SessionID, identity);
  }

  return result;
}

// Exposed for tests.
export const _internal = {
  getLinuxIdentities,
  getMacIdentities,
  getWindowsIdentities,
  physicalWidth,
  physicalHeight,
  WINDOWS_PS_SCRIPT,
};
