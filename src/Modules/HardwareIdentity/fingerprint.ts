// Pure derivation logic for the client's hardware-bound identity.
//
// Machines are deployed by disk imaging (Clonezilla). Anything stored on disk
// is therefore cloned along with the image, which is why the identity CANNOT
// come from Profile.json, /etc/machine-id or the Windows registry MachineGuid
// (all of which node-machine-id reads). Only firmware (SMBIOS/DMI) and the
// NIC survive imaging while still differing between two physical machines.
//
// Everything in this file is pure: no I/O, no platform access. The probes live
// in ./probes.ts so this logic stays directly unit-testable.

import os from 'node:os';
import { v5 as uuidv5 } from 'uuid';

/** The subset of an `os.networkInterfaces()` address entry this module reads. */
export interface MacCandidateAddress {
  mac?: string;
  internal?: boolean;
}

/** Shape of `os.networkInterfaces()`, loosened so tests can pass fixtures. */
export type NetworkInterfaceMap = Record<string, MacCandidateAddress[] | undefined>;

// Changing either of these re-derives a different UUID for EVERY client in
// EVERY fleet, silently unadopting all of them. They are effectively permanent.
// Rev VERSION only as a deliberate, announced migration.
const SHOWTRAK_IDENTITY_NAMESPACE_DO_NOT_CHANGE = '11c3a620-69eb-412a-a88d-8150fe4cc4f3';
export const VERSION = 'v1';

// SMBIOS UUIDs that are real-looking but shipped identically across entire
// production batches, so they identify a model rather than a machine. Treating
// one as an identity would recreate the duplicate-ID bug on every unit.
const BOGUS_UUIDS = new Set([
  '00000000-0000-0000-0000-000000000000',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  // AMI / EDK II reference defaults.
  '03000200-0400-0500-0006-000700080009',
  '03020100-0504-0706-0809-0a0b0c0d0e0f',
  '00020003-0004-0005-0006-000700080009',
  '12345678-1234-5678-1234-567812345678',
]);

// Vendors write these into the UUID field when the value was never programmed.
const BOGUS_STRINGS = new Set([
  'not settable',
  'not present',
  'not specified',
  'not applicable',
  'default string',
  'to be filled by o.e.m.',
  'to be filled by oem',
  'system serial number',
  'filled by oem',
  'oem',
  'unknown',
  'none',
  'n/a',
  'invalid',
  '0',
]);

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Virtual adapter OUIs. Never part of a physical identity: on a bare-metal
// machine they belong to host-side virtual adapters, which come and go. Inside a
// virtual machine they are the hypervisor-assigned NICs, which SelectVmMacs
// uses as a last resort (see below). Changing this list changes which MACs a
// physical identity is derived from, so it is effectively permanent too.
//
// Proxmox VE 8.1+ assigns MACs from its own registered OUI (BC:24:11), which is
// deliberately absent: those VMs have always derived a 'mac' identity, and
// adding it here would re-derive every one of them.
const VIRTUAL_OUIS = [
  '000569',
  '000c29',
  '001c14',
  '005056', // VMware
  '080027',
  '0a0027', // VirtualBox
  '00155d', // Hyper-V
  '00163e', // Xen
  '001c42', // Parallels
  '020000', // QEMU/misc
];

const VIRTUAL_NAME_PATTERN =
  /^(lo|lo\d|docker|veth|br-|virbr|tun|tap|vmnet|vboxnet|utun|awdl|llw|bridge|zt|wg|ppp|vEthernet|VMware|VirtualBox|Bluetooth|TAP-|Npcap|Loopback|WAN Miniport|Teredo|isatap|Microsoft Wi-Fi Direct)/i;

// Reject a firmware id we cannot trust to be unique to this machine.
// Anything rejected here falls through to the MAC-derived identity.
export function IsTrustworthyFirmwareId(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (BOGUS_STRINGS.has(trimmed.toLowerCase())) return false;

  const normalized = trimmed.toLowerCase();
  if (!UUID_SHAPE.test(normalized)) return false;
  if (BOGUS_UUIDS.has(normalized)) return false;

  // A near-constant UUID (e.g. all 1s, or 0s with a stray digit) is a firmware
  // placeholder rather than a real identifier. Note this deliberately does NOT
  // reject by vendor prefix: Dell's 4C4C4544-* is a legitimate service-tag
  // encoding with plenty of entropy in the remaining nibbles.
  const nibbles = new Set(normalized.replace(/-/g, ''));
  if (nibbles.size <= 2) return false;

  return true;
}

// 'aa:bb:cc:dd:ee:ff' -> 'aabbccddeeff'. Returns null when unusable.
export function NormalizeMac(mac: unknown): string | null {
  if (typeof mac !== 'string') return null;
  const hex = mac
    .trim()
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '');
  if (hex.length !== 12) return null;
  if (/^0+$/.test(hex)) return null;
  return hex;
}

function IsVirtualMac(hex: string): boolean {
  const firstOctet = parseInt(hex.slice(0, 2), 16);
  if (Number.isNaN(firstOctet)) return true;
  // Locally-administered bit: covers Docker 02:42:*, QEMU 52:54:00 and
  // Windows randomized Wi-Fi hardware addresses in a single check.
  if (firstOctet & 0x02) return true;
  // Multicast bit: never a real interface address.
  if (firstOctet & 0x01) return true;
  return VIRTUAL_OUIS.includes(hex.slice(0, 6));
}

// Pick the MACs that plausibly belong to soldered/physical NICs, sorted so the
// result is stable regardless of enumeration order.
// Accepts the shape of os.networkInterfaces().
export function SelectPhysicalMacs(interfaces: NetworkInterfaceMap | null | undefined): string[] {
  if (!interfaces || typeof interfaces !== 'object') return [];
  const found = new Set<string>();

  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!Array.isArray(addresses)) continue;
    if (VIRTUAL_NAME_PATTERN.test(name)) continue;

    for (const address of addresses) {
      if (!address || address.internal) continue;
      const hex = NormalizeMac(address.mac);
      if (!hex) continue;
      if (IsVirtualMac(hex)) continue;
      found.add(hex);
    }
  }

  return Array.from(found).sort();
}

export function GetPhysicalMacs(): string[] {
  try {
    return SelectPhysicalMacs(os.networkInterfaces());
  } catch (_error) {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Virtual machines
// ---------------------------------------------------------------------------
// Only reached when there is no trustworthy firmware id AND no physical MAC,
// which is exactly the case that used to end in a random identity (in practice:
// a Linux VM running the Client as a normal user, or plain QEMU with no -uuid).
// A machine that resolved 'firmware' or 'mac' before never gets this far, so
// this tier cannot change an existing identity.
//
// A VM's NIC addresses live in the VM's configuration on the hypervisor, not on
// its disk, and every hypervisor gives a clone new ones, so they make a usable
// clone-safe identity in the same way a physical NIC does.

// Hypervisor-assigned NIC prefixes: the globally administered virtual OUIs, plus
// QEMU/KVM/libvirt's fixed 52:54:00 (locally administered, but always the same
// prefix and always a VM NIC). 02:00:00 is left out: it is not tied to a
// hypervisor.
const HYPERVISOR_NIC_PREFIXES = [...VIRTUAL_OUIS.filter((Oui) => Oui !== '020000'), '525400'];

/** The VM-detection evidence probes.ts collects. All optional, all untrusted. */
export interface VirtualMachineEvidence {
  SysVendor?: string | null;
  ProductName?: string | null;
  HypervisorType?: string | null;
  CpuInfo?: string | null;
}

const VM_DMI_PATTERN =
  /\b(qemu|kvm|vmware|virtualbox|innotek|xen|parallels|bochs|bhyve|openstack|virtual machine|hvm domu|google compute engine|amazon ec2)\b|^standard pc \(/i;

// True only on positive evidence that this is a virtual machine. Used solely to
// allow locally administered NIC addresses (e.g. Proxmox before 8.1, which
// generated random ones) into the VM identity; on a physical machine those are
// usually randomised and would make the identity unstable.
export function LooksLikeVirtualMachine(
  evidence: VirtualMachineEvidence | null | undefined
): boolean {
  if (!evidence || typeof evidence !== 'object') return false;
  const dmi = [evidence.SysVendor, evidence.ProductName]
    .filter((Value): Value is string => typeof Value === 'string')
    .map((Value) => Value.trim());
  if (dmi.some((Value) => VM_DMI_PATTERN.test(Value))) return true;
  if (typeof evidence.HypervisorType === 'string' && evidence.HypervisorType.trim()) return true;
  if (
    typeof evidence.CpuInfo === 'string' &&
    /^flags\s*:.*\bhypervisor\b/m.test(evidence.CpuInfo)
  ) {
    return true;
  }
  return false;
}

// Pick a VM's hypervisor-assigned NIC addresses, sorted for stability. The
// interface-name filter still applies, so container bridges, VPN tunnels and the
// like never count. Hypervisor-prefixed addresses win; other locally
// administered unicast addresses are only used when there are none and the
// caller has positive evidence this is a VM.
export function SelectVmMacs(
  interfaces: NetworkInterfaceMap | null | undefined,
  { AllowLocallyAdministered = false }: { AllowLocallyAdministered?: boolean } = {}
): string[] {
  if (!interfaces || typeof interfaces !== 'object') return [];
  const hypervisor = new Set<string>();
  const local = new Set<string>();

  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!Array.isArray(addresses)) continue;
    if (VIRTUAL_NAME_PATTERN.test(name)) continue;

    for (const address of addresses) {
      if (!address || address.internal) continue;
      const hex = NormalizeMac(address.mac);
      if (!hex) continue;
      const firstOctet = parseInt(hex.slice(0, 2), 16);
      if (firstOctet & 0x01) continue; // multicast
      if (HYPERVISOR_NIC_PREFIXES.includes(hex.slice(0, 6))) hypervisor.add(hex);
      else if (firstOctet & 0x02) local.add(hex);
    }
  }

  if (hypervisor.size) return Array.from(hypervisor).sort();
  return AllowLocallyAdministered ? Array.from(local).sort() : [];
}

export function GetVmMacs(evidence: VirtualMachineEvidence | null): string[] {
  try {
    return SelectVmMacs(os.networkInterfaces(), {
      AllowLocallyAdministered: LooksLikeVirtualMachine(evidence),
    });
  } catch (_error) {
    return [];
  }
}

// Derive the stable UUID. `source` is tagged into the name so that a firmware
// id and a MAC set that happen to share a string can never collide, and so a
// machine that gains firmware access later re-derives deliberately.
export function DeriveUUID(source: string, evidence: string): string {
  const name = `showtrak:${VERSION}:${source}:${evidence}`;
  return uuidv5(name, SHOWTRAK_IDENTITY_NAMESPACE_DO_NOT_CHANGE);
}

// The witness is the evidence we re-check on every boot to detect a clone.
export function MacWitness(macs: string[]): string {
  return macs.join('|');
}

export function ParseMacWitness(witness: unknown): string[] {
  if (typeof witness !== 'string' || !witness) return [];
  return witness.split('|').filter(Boolean);
}

export const _internal = {
  IsVirtualMac,
  HYPERVISOR_NIC_PREFIXES,
  BOGUS_UUIDS,
  BOGUS_STRINGS,
  SHOWTRAK_IDENTITY_NAMESPACE_DO_NOT_CHANGE,
};
