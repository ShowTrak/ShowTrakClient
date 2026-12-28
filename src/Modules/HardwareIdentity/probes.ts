// Per-platform firmware identifier acquisition.
//
// BEST-EFFORT and FAIL-SOFT throughout: any probe may return null (permissions,
// missing tools, unusual hardware) and the caller falls back to a MAC-derived
// identity. Probes are injectable so the logic is testable without touching the
// real OS. Mirrors the approach in ../DisplayMonitor/identity.ts.

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { LowerChildPriority } from '../Utils/process-priority';
import { NormalizeMac, type VirtualMachineEvidence } from './fingerprint';

const PROBE_TIMEOUT_MS = 5000;

/**
 * What asking the firmware came to. A machine that says it has no id (or lets
 * us read none) has answered, and will say the same next time. One that ran out
 * of time, or whose tool failed, has not: it may well answer when asked again.
 */
export interface FirmwareAnswer {
  Id: string | null;
  Answered: boolean;
}

const NO_FIRMWARE_ID: FirmwareAnswer = { Id: null, Answered: true };
const NO_ANSWER: FirmwareAnswer = { Id: null, Answered: false };

/**
 * Injectable command runner. Resolves null when the command gave no answer (it
 * ran out of time or failed), and '' when this machine has no such command.
 */
export type CommandRunner = (
  command: string,
  args: string[],
  options?: { timeout?: number }
) => Promise<string | null>;

/** Injectable file reader matching the `fs.readFileSync(path, 'utf-8')` shape. */
export type FileReader = (path: string, encoding: BufferEncoding) => string | Buffer;

function runCommand(
  command: string,
  args: string[],
  { timeout = PROBE_TIMEOUT_MS }: { timeout?: number } = {}
): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const Child = execFile(
        command,
        args,
        { timeout, maxBuffer: 1024 * 1024, windowsHide: true },
        (error, stdout) => {
          if (error) return resolve(error.code === 'ENOENT' ? '' : null);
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
// Windows: SMBIOS UUID via CIM.
// ---------------------------------------------------------------------------
// root\cimv2 is readable by Authenticated Users, so this needs no elevation.
// Deliberately NOT `wmic csproduct get uuid`: wmic is deprecated and removed in
// Windows 11 24H2 / Server 2025.
const WINDOWS_PS_COMMAND =
  'Get-CimInstance -ClassName Win32_ComputerSystemProduct | Select-Object -ExpandProperty UUID';

function parseWindowsUUID(stdout: string | null): string | null {
  if (!stdout) return null;
  const value = stdout.trim();
  return value || null;
}

async function getWindowsFirmwareId(
  exec: CommandRunner = runCommand,
  timeout: number = PROBE_TIMEOUT_MS
): Promise<FirmwareAnswer> {
  const stdout = await exec(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PS_COMMAND],
    { timeout }
  );
  return stdout === null ? NO_ANSWER : { Id: parseWindowsUUID(stdout), Answered: true };
}

// ---------------------------------------------------------------------------
// macOS: IOPlatformUUID. Readable as a normal user.
// ---------------------------------------------------------------------------
function parseMacUUID(stdout: string | null): string | null {
  if (!stdout) return null;
  const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout);
  return match ? (match[1] ?? '').trim() || null : null;
}

async function getMacFirmwareId(
  exec: CommandRunner = runCommand,
  timeout: number = PROBE_TIMEOUT_MS
): Promise<FirmwareAnswer> {
  const stdout = await exec('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout });
  return stdout === null ? NO_ANSWER : { Id: parseMacUUID(stdout), Answered: true };
}

// ---------------------------------------------------------------------------
// Linux: DMI. All of these are mode 0400 (root-only), so an unprivileged
// Electron session will typically read none of them and fall back to MAC. We
// still try: kiosk/root deployments benefit, and a failed read is cheap.
//
// We never cache the value to disk to work around the permission problem: a
// cached file is exactly what Clonezilla clones, which is the bug we are
// fixing. Live read or nothing.
// ---------------------------------------------------------------------------
const LINUX_DMI_PATHS = [
  '/sys/class/dmi/id/product_uuid',
  '/sys/class/dmi/id/board_serial',
  '/sys/class/dmi/id/product_serial',
];

function getLinuxFirmwareId(readFile: FileReader = fs.readFileSync): string | null {
  for (const dmiPath of LINUX_DMI_PATHS) {
    try {
      const value = String(readFile(dmiPath, 'utf-8')).trim();
      if (value) return value;
    } catch (_error) {
      // Almost always EACCES for a non-root client. Try the next path.
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Virtual machine evidence (Linux). Unlike product_uuid these are world-
// readable, so they work for a normal user. Read live, never cached. Windows and
// macOS VMs expose a per-VM firmware id to a normal user, so they never need it.
// ---------------------------------------------------------------------------
const LINUX_VM_EVIDENCE_PATHS = {
  SysVendor: '/sys/class/dmi/id/sys_vendor',
  ProductName: '/sys/class/dmi/id/product_name',
  HypervisorType: '/sys/hypervisor/type',
  CpuInfo: '/proc/cpuinfo',
} as const;

function readOptional(readFile: FileReader, filePath: string): string | null {
  try {
    return String(readFile(filePath, 'utf-8'));
  } catch (_error) {
    return null;
  }
}

function getLinuxVmEvidence(readFile: FileReader = fs.readFileSync): VirtualMachineEvidence {
  const Evidence: VirtualMachineEvidence = {};
  for (const [Key, FilePath] of Object.entries(LINUX_VM_EVIDENCE_PATHS)) {
    Evidence[Key as keyof VirtualMachineEvidence] = readOptional(readFile, FilePath);
  }
  return Evidence;
}

export function GetVirtualMachineEvidence(
  platform: string = os.platform()
): VirtualMachineEvidence | null {
  try {
    return platform === 'linux' ? getLinuxVmEvidence() : null;
  } catch (_error) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Network cards built into this machine (Linux), whether they are in use or not:
// os.networkInterfaces() leaves out one without a link or an address. Live from
// sysfs, so a card is only ever listed on the machine it is in. Adapters that go
// from one machine to the next (USB, a Thunderbolt dock) are left out.
// ---------------------------------------------------------------------------
const LINUX_NET_CLASS = '/sys/class/net';

export function GetBuiltInMacs(
  platform: string = os.platform(),
  netClass: string = LINUX_NET_CLASS
): string[] {
  if (platform !== 'linux') return [];
  const Macs: string[] = [];
  try {
    for (const Name of fs.readdirSync(netClass)) {
      const Card = path.join(netClass, Name);
      let Device: string;
      try {
        Device = fs.realpathSync(path.join(Card, 'device'));
      } catch (_error) {
        continue; // A bridge, a tunnel, a container's: no hardware behind it.
      }
      if (/\/usb\d/.test(Device)) continue;
      if (readOptional(fs.readFileSync, path.join(Device, 'removable'))?.trim() === 'removable') {
        continue;
      }
      // A Wi-Fi card that is not connected often shows a made-up address; the
      // second file has its own.
      for (const File of ['address', 'phy80211/macaddress']) {
        const Mac = NormalizeMac(readOptional(fs.readFileSync, path.join(Card, File)));
        if (Mac) Macs.push(Mac);
      }
    }
  } catch (_error) {
    // No sysfs: only the cards in use are known.
  }
  return Macs;
}

// Dispatch to the correct platform probe, which gets `timeout` ms to answer.
// Fail-soft: never throws.
export async function GetFirmwareId(
  timeout: number = PROBE_TIMEOUT_MS,
  platform: string = os.platform()
): Promise<FirmwareAnswer> {
  try {
    switch (platform) {
      case 'win32':
        return await getWindowsFirmwareId(runCommand, timeout);
      case 'darwin':
        return await getMacFirmwareId(runCommand, timeout);
      case 'linux':
        // Plain file reads: an unreadable one is unreadable however long we wait.
        return { Id: getLinuxFirmwareId(), Answered: true };
      default:
        return NO_FIRMWARE_ID;
    }
  } catch (_error) {
    return NO_ANSWER;
  }
}

// Exposed for tests.
export const _internal = {
  runCommand,
  parseWindowsUUID,
  parseMacUUID,
  getWindowsFirmwareId,
  getMacFirmwareId,
  getLinuxFirmwareId,
  getLinuxVmEvidence,
  LINUX_DMI_PATHS,
  LINUX_VM_EVIDENCE_PATHS,
  PROBE_TIMEOUT_MS,
};
