// Resolves this machine's durable identity.
//
// The client's UUID must survive re-imaging (same machine -> same UUID) while
// differing between two machines cloned from one image. That rules out any
// on-disk value; see ./fingerprint.ts for the full reasoning.
//
// Resolution order:
//   1. Firmware (SMBIOS/DMI/IOPlatformUUID) - ideal, truly per-machine.
//   2. Physical MAC addresses          - survives imaging, lives in the NIC.
//   3. VM NIC addresses                - a virtual machine's hypervisor-assigned
//                                        NICs, only when 1 and 2 found nothing.
//   4. Random                          - last resort so we never crash-loop.

// randomUUID is Node's own RFC 4122 v4 generator - the `uuid` package is still
// a dependency here, but only for v5 (namespaced, deterministic), which node:crypto
// has no equivalent for. See ./fingerprint.
import { randomUUID } from 'crypto';

import { setTimeout as Delay } from 'node:timers/promises';

import type { ResolvedIdentity } from '../../types/client';
import { CreateLogger } from '../Logger';
import {
  GetBuiltInMacs,
  GetFirmwareId,
  GetVirtualMachineEvidence,
  type FirmwareAnswer,
} from './probes';
import {
  IsTrustworthyFirmwareId,
  GetPhysicalMacs,
  GetVmMacs,
  DeriveUUID,
  MacWitness,
  ParseMacWitness,
} from './fingerprint';

const Logger = CreateLogger('HardwareIdentity');

/** How long the firmware gets to answer, and how often it is asked. */
interface Patience {
  /** For all the tries together. */
  ProbeMs: number;
  /** Outer guard for a child process that ignores the execFile timeout/SIGTERM. */
  ResolveMs: number;
  Tries: number;
}

// Checking an identity that is there already: an answer that does not come
// leaves it as it is, so there is nothing to wait for.
const FOR_CHECKING: Patience = { ProbeMs: 5_000, ResolveMs: 6_000, Tries: 1 };

// Making one. The UUID stands on this answer from then on, and a slow Windows
// machine can need far more than five seconds for it: the first start after an
// install, or the first after switching on, when PowerShell and WMI are not in
// memory yet. Only the time runs out here; one that has no id says so at once.
const FOR_A_NEW_IDENTITY: Patience = { ProbeMs: 60_000, ResolveMs: 62_000, Tries: 3 };

// Between tries, when a question failed at once (WMI not up yet, say).
const RETRY_PAUSE_MS = 2_000;

interface Resolution {
  Identity: ResolvedIdentity;
  /** False when it was derived without the firmware having answered. */
  Answered: boolean;
}

async function AskFirmware({ ProbeMs, Tries }: Patience): Promise<FirmwareAnswer> {
  const Started = performance.now();
  for (let Try = 1; ; Try++) {
    const Left = ProbeMs - (performance.now() - Started);
    const Answer = await GetFirmwareId(Math.max(1, Math.round(Left)));
    if (Answer.Answered) return Answer;
    const Seconds = ((performance.now() - Started) / 1000).toFixed(1);
    Logger.warn(`The firmware gave no machine id after ${Seconds} s (try ${Try} of ${Tries}).`);
    const StillLeft = ProbeMs - (performance.now() - Started);
    if (Try >= Tries || StillLeft <= RETRY_PAUSE_MS) return Answer;
    await Delay(RETRY_PAUSE_MS);
  }
}

async function ResolveOnce(Limits: Patience = FOR_CHECKING): Promise<Resolution> {
  const { Id: FirmwareId, Answered } = await AskFirmware(Limits);

  if (FirmwareId && IsTrustworthyFirmwareId(FirmwareId)) {
    const Witness = FirmwareId.trim().toLowerCase();
    return {
      Identity: { UUID: DeriveUUID('firmware', Witness), Source: 'firmware', Witness },
      Answered,
    };
  }

  if (FirmwareId) {
    Logger.warn(
      `Firmware reported an untrustworthy machine id (${FirmwareId.trim()}); falling back to MAC.`
    );
  }

  return { Identity: FallbackIdentity(), Answered };
}

// Identity derived without the firmware probe: when it has no trustworthy
// answer, times out or throws.
function FallbackIdentity(): ResolvedIdentity {
  const Macs = GetPhysicalMacs();
  if (Macs.length) {
    const Witness = MacWitness(Macs);
    return { UUID: DeriveUUID('mac', Witness), Source: 'mac', Witness };
  }
  // Tagged 'vmmac' rather than 'mac', so it can never derive the same UUID as a
  // physical identity even for the same address set.
  const VmMacs = GetVmMacs(GetVirtualMachineEvidence());
  if (VmMacs.length) {
    const Witness = MacWitness(VmMacs);
    return { UUID: DeriveUUID('vmmac', Witness), Source: 'vmmac', Witness };
  }
  return { UUID: randomUUID(), Source: 'random', Witness: null };
}

async function ResolveGuarded(Limits: Patience = FOR_CHECKING): Promise<Resolution> {
  let Resolved: Resolution;
  let Timer: NodeJS.Timeout | null = null;

  try {
    // Outer cap in case a child process ignores execFile's own timeout/SIGTERM.
    // The timer is deliberately NOT unref'd -- it must be able to fire on its
    // own -- so it is always cleared below, including on the happy path.
    const Timeout = new Promise<Resolution>((resolve) => {
      Timer = setTimeout(() => {
        Logger.error('Hardware identity probe timed out; deriving without firmware.');
        resolve({ Identity: FallbackIdentity(), Answered: false });
      }, Limits.ResolveMs);
    });

    Resolved = await Promise.race([ResolveOnce(Limits), Timeout]);
  } catch (Err) {
    Logger.error('Hardware identity resolution failed unexpectedly', Err);
    Resolved = { Identity: FallbackIdentity(), Answered: false };
  } finally {
    if (Timer) clearTimeout(Timer);
  }

  const { Identity } = Resolved;
  switch (Identity.Source) {
    case 'firmware':
      Logger.log(`Identity resolved from firmware machine id (${Identity.UUID}).`);
      break;
    case 'mac':
      Logger.warn(
        `No trustworthy firmware machine id; identity derived from ${
          Identity.Witness.split('|').length
        } physical MAC(s) (${Identity.UUID}).`
      );
      break;
    case 'vmmac':
      Logger.warn(
        `No trustworthy firmware machine id and no physical MAC; identity derived from ${
          Identity.Witness.split('|').length
        } virtual machine NIC address(es) (${Identity.UUID}).`
      );
      break;
    default:
      Logger.error(
        'No firmware id and no physical MAC available; identity is RANDOM and will not survive ' +
          're-imaging or disk cloning. This machine may collide with a clone.'
      );
      break;
  }

  return Resolved;
}

// Memoized for the process lifetime: hardware does not change mid-session, and
// GetProfile() (the caller) runs on every reconnect and UI refresh, so an
// unmemoized probe would respawn PowerShell repeatedly.
let Checked: Promise<Resolution> | null = null;
// Asked again with more time because an identity was to be made. What it found
// is the better answer from then on, for every caller.
let Settled: Promise<Resolution> | null = null;
// The same once it is there. Until then only a caller that is making an identity
// waits for it: everyone else (the start, a reconnect, the config window) goes by
// the first look, so a silent firmware does not hold them.
let SettledAnswer: Resolution | null = null;

export const Manager = {
  /**
   * This machine's identity. `ForNewIdentity` when a UUID is about to be made
   * or replaced from it: the firmware is then given the time a slow machine
   * needs, unless it has answered already.
   */
  async Resolve({ ForNewIdentity = false } = {}): Promise<ResolvedIdentity> {
    if (ForNewIdentity && !Settled) {
      const Known = Checked ? await Checked : null;
      if (Known?.Answered) return Known.Identity;
      Settled ??= ResolveGuarded(FOR_A_NEW_IDENTITY).then((Found) => (SettledAnswer = Found));
    }
    if (ForNewIdentity && Settled) return (await Settled).Identity;
    if (SettledAnswer) return SettledAnswer.Identity;
    if (Settled && !Checked) return (await Settled).Identity;
    Checked ??= ResolveGuarded();
    return (await Checked).Identity;
  },

  /**
   * The network cards this machine has now, as the witness an identity of that
   * source would have; '' when it has none. For telling whether an identity
   * made from them is still this machine's when the firmware has answered since.
   */
  NicWitness(Source: 'mac' | 'vmmac'): string {
    return MacWitness(
      Source === 'mac' ? GetPhysicalMacs() : GetVmMacs(GetVirtualMachineEvidence())
    );
  },

  /**
   * `Live`, the cards in use now, with those of `Remembered` that are built into
   * this machine but not in use: the switch is not on yet, or only the Wi-Fi is
   * connected. They still tell that this is the same machine. (Linux only.)
   */
  WithCardsNotInUse(Remembered: unknown, Live: string): string {
    if (!Live) return Live;
    const InUse = ParseMacWitness(Live);
    const Missing = ParseMacWitness(Remembered).filter((Mac) => !InUse.includes(Mac));
    if (!Missing.length) return Live;
    const BuiltIn = GetBuiltInMacs();
    const NotInUse = Missing.filter((Mac) => BuiltIn.includes(Mac));
    return NotInUse.length ? MacWitness([...InUse, ...NotInUse].sort()) : Live;
  },

  // Test seam only.
  _reset(): void {
    Checked = null;
    Settled = null;
    SettledAnswer = null;
  },
};

export const _internal = {
  AskFirmware,
  ResolveOnce,
  ResolveGuarded,
  FOR_CHECKING,
  FOR_A_NEW_IDENTITY,
  RETRY_PAUSE_MS,
};
