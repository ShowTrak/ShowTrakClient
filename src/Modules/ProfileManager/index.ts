import path from 'node:path';
import fs from 'node:fs';

import type { ClientProfile, ManualServer, ProfileIdentity } from '@showtrak/protocol/client';
import type { ResolvedClientProfile, ResolvedIdentity } from '../../types/client';
import { CreateLogger } from '../Logger';
import { Manager as AppDataManager } from '../AppData';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as HardwareIdentityManager } from '../HardwareIdentity';
import { ParseMacWitness } from '../HardwareIdentity/fingerprint';
import { ReadIdentityToken, type Unverified } from '../Utils';
import { IsRecord } from '@showtrak/protocol/common';
import { ReadTextFileSync, ReplaceFileSync } from '../Utils/held-files';

const Logger = CreateLogger('ProfileManager');

const ProfilePath = path.join(AppDataManager.GetProfileDirectory(), 'Profile.json');
const ManualServerPath = path.join(AppDataManager.GetProfileDirectory(), 'ManualServer.json');

// Write Profile.json atomically. A torn write leaves a profile with no UUID,
// which trips the self-heal path below and silently changes the client's
// identity -- so the temp-file + rename is protecting identity, not just JSON.
// ReplaceFileSync also flushes the temp file before the rename: without that, a
// power cut (the usual way a show machine goes down) can land the rename before
// the data and leave an empty Profile.json.
function WriteProfileFile(Profile: ClientProfile): void {
  ReplaceFileSync(ProfilePath, JSON.stringify(Profile, null, 2));
}

// Every mutation below rebuilds the profile object from scratch and carries
// only the fields it cares about. Identity must survive all of them: dropping
// it would make the next boot treat the profile as legacy and re-derive,
// unadopting the client for no reason.
function WriteProfile(Next: ClientProfile, Previous: ClientProfile | null): ClientProfile {
  const Merged: ClientProfile = {
    ...Next,
    ...(Previous && Previous.Identity ? { Identity: Previous.Identity } : {}),
  };
  WriteProfileFile(Merged);
  return Merged;
}

// Normalize a manually configured server endpoint. Returns a sanitized
// { Host, Port } object or null when the input is invalid. Host may be an
// IPv4/IPv6 literal or a DNS hostname so the agent can reach a server that
// lives on a different VLAN/subnet where mDNS discovery cannot reach.
function NormalizeManualServer(Host: unknown, Port: unknown): ManualServer | null {
  const NormalizedHost = typeof Host === 'string' ? Host.trim() : '';
  if (!NormalizedHost) return null;
  const NormalizedPort = Number(Port);
  if (!Number.isInteger(NormalizedPort) || NormalizedPort < 1 || NormalizedPort > 65535) {
    return null;
  }
  return { Host: NormalizedHost, Port: NormalizedPort };
}

function ReadManualServerFromDisk(): ManualServer | null {
  if (!fs.existsSync(ManualServerPath)) return null;
  try {
    const Parsed: unknown = JSON.parse(ReadTextFileSync(ManualServerPath));
    if (!IsRecord(Parsed)) return null;
    const Stored: Unverified<ManualServer> = Parsed;
    return NormalizeManualServer(Stored.Host, Stored.Port);
  } catch (Err) {
    Logger.error('Failed to read ManualServer.json', Err);
    return null;
  }
}

function WriteManualServerToDisk(ManualServer: ManualServer): void {
  ReplaceFileSync(ManualServerPath, JSON.stringify(ManualServer, null, 2));
}

function DeleteManualServerFromDisk(): void {
  try {
    if (fs.existsSync(ManualServerPath)) fs.unlinkSync(ManualServerPath);
  } catch (Err) {
    Logger.error('Failed to remove ManualServer.json', Err);
  }
}

function AttachManualServer(Profile: ClientProfile): ClientProfile {
  const ManualServer = ReadManualServerFromDisk();
  return ManualServer ? { ...Profile, ManualServer } : Profile;
}

function StripLegacyManualServer(Profile: ClientProfile): ClientProfile {
  if (!Profile || !Profile.ManualServer) return Profile;
  const ManualServer = NormalizeManualServer(Profile.ManualServer.Host, Profile.ManualServer.Port);
  const SanitizedProfile: ClientProfile = { ...Profile };
  delete SanitizedProfile.ManualServer;
  WriteProfileFile(SanitizedProfile);
  if (ManualServer) {
    WriteManualServerToDisk(ManualServer);
    Logger.log('Migrated legacy manual server endpoint to ManualServer.json');
  }
  return SanitizedProfile;
}

function BuildIdentityBlock(Identity: ResolvedIdentity): ProfileIdentity {
  return {
    Version: 1,
    Source: Identity.Source,
    Witness: Identity.Witness,
    ResolvedAt: Date.now(),
  };
}

/**
 * Write a fresh, unadopted profile and drop any manual server. The UUID is this
 * machine's own hardware identity rather than a new random one, so a reset is
 * idempotent w.r.t. the UUID and does not orphan the client on its server (but
 * for one still on an identity from its network cards, which moves to its
 * firmware's here).
 */
async function WriteFreshProfile(KeepManualServer = false): Promise<ClientProfile> {
  const Identity = await HardwareIdentityManager.Resolve({ ForNewIdentity: true });
  const NewProfile: ClientProfile = {
    UUID: Identity.UUID,
    Adopted: false,
    Identity: BuildIdentityBlock(Identity),
  };
  WriteProfileFile(NewProfile);
  if (!KeepManualServer) DeleteManualServerFromDisk();
  return NewProfile;
}

function IsMacSource(Source: unknown): Source is 'mac' | 'vmmac' {
  return Source === 'mac' || Source === 'vmmac';
}

function MacSetsOverlap(CachedWitness: unknown, LiveWitness: unknown): boolean {
  const CachedMacs = ParseMacWitness(CachedWitness);
  return ParseMacWitness(LiveWitness).some((Mac) => CachedMacs.includes(Mac));
}

// Whether these can be the cards of one machine, for the one time that is all
// there is to go by: nothing but cards added, or nothing but cards gone. When
// each set has one the other lacks, a card they share may as well be a USB
// adapter that went from one machine to the next.
function CouldBeTheSameCards(CachedWitness: unknown, LiveWitness: unknown): boolean {
  const Cached = ParseMacWitness(CachedWitness);
  const Live = ParseMacWitness(LiveWitness);
  if (!Cached.length || !Live.length) return false;
  return Cached.every((Mac) => Live.includes(Mac)) || Live.every((Mac) => Cached.includes(Mac));
}

function Rederived(Profile: ClientProfile, Live: ResolvedIdentity): ClientProfile {
  return { ...Profile, UUID: Live.UUID, Identity: BuildIdentityBlock(Live) };
}

// A profile whose UUID is random (no firmware id and no usable MAC when it was
// made). Its UUID is never re-derived just because evidence has appeared: that
// would unadopt a working client. Instead the first evidence seen is pinned
// beside it, and from then on a mismatch with that evidence is treated exactly
// like any other clone.
//
// Source stays 'random' and the pin lives in its own fields, so an older Client
// reading this profile (after a rollback) still takes its keep-the-UUID path.
function JudgePinnedRandom(
  Profile: ClientProfile,
  Cached: ProfileIdentity,
  Live: Exclude<ResolvedIdentity, { Source: 'random' }>
): ClientProfile {
  const Pin = (Witness: string): ClientProfile => ({
    ...Profile,
    Identity: { ...Cached, PinnedSource: Live.Source, PinnedWitness: Witness },
  });
  const Rederive = (): ClientProfile => {
    Logger.warn(
      `This random identity was pinned to different ${Cached.PinnedSource} evidence ` +
        '(disk clone or hardware swap); re-deriving identity.'
    );
    return Rederived(Profile, Live);
  };

  if (!Cached.PinnedSource || typeof Cached.PinnedWitness !== 'string' || !Cached.PinnedWitness) {
    Logger.log(
      `Pinning ${Live.Source} evidence to this random identity (${Profile.UUID}); the UUID is unchanged.`
    );
    return Pin(Live.Witness);
  }

  // Different kind of evidence (e.g. a VM later run as root now reads firmware):
  // nothing to compare against, so keep everything as it is.
  if (Cached.PinnedSource !== Live.Source) return Profile;

  if (Live.Source === 'firmware') {
    return Cached.PinnedWitness === Live.Witness ? Profile : Rederive();
  }

  const Cards = HardwareIdentityManager.WithCardsNotInUse(Cached.PinnedWitness, Live.Witness);
  if (!MacSetsOverlap(Cached.PinnedWitness, Cards)) return Rederive();
  if (Cached.PinnedWitness !== Cards) {
    Logger.log('Pinned MAC set changed but still overlaps; keeping UUID, refreshing pin.');
    return Pin(Cards);
  }
  return Profile;
}

// Whether a server may know this client by its UUID: it is adopted, or it was
// and still says which server to (that server takes it back by its UUID).
function MayBeKnownToAServer(Profile: ClientProfile): boolean {
  return Profile.Adopted === true || !!Profile.ServerIdentityLock;
}

// The firmware answers, but this UUID was made from network cards: it gave no
// answer when the profile was made (a slow machine, or a client since run as
// root on Linux).
//
// The firmware id is the better identity, but moving to it changes the UUID,
// and a server that adopted the client would no longer know it. So the client
// only moves while no server can know it. After that the UUID stays, and the
// firmware id is pinned beside it, which tells a clone from this machine from
// then on. Before there is a pin, the network cards do.
function JudgeFirmwareForNicIdentity(
  Profile: ClientProfile,
  Cached: ProfileIdentity & { Source: 'mac' | 'vmmac' },
  Live: Extract<ResolvedIdentity, { Source: 'firmware' }>
): ClientProfile {
  if (Cached.Source === 'mac' && !MayBeKnownToAServer(Profile)) {
    Logger.warn('Firmware machine id is now readable; upgrading identity from MAC to firmware.');
    return Rederived(Profile, Live);
  }

  const Nics = HardwareIdentityManager.WithCardsNotInUse(
    Cached.Witness,
    HardwareIdentityManager.NicWitness(Cached.Source)
  );
  const IsPinned = Cached.PinnedSource === 'firmware' && !!Cached.PinnedWitness;
  // No card is up yet and nothing is pinned: nothing to tell by, so it is left
  // for the next look, like any probe that came back empty.
  if (!IsPinned && !Nics) return Profile;

  const SameMachine = IsPinned
    ? Cached.PinnedWitness === Live.Witness
    : CouldBeTheSameCards(Cached.Witness, Nics);
  if (!SameMachine) {
    Logger.warn(
      `This identity was made from the network cards of another machine (disk clone${
        IsPinned ? ' or motherboard swap' : ' or NIC swap'
      }); re-deriving identity from the firmware machine id.`
    );
    return Rederived(Profile, Live);
  }

  // The cards are kept current too: they are what is compared at a start where
  // the firmware is slow again.
  const Witness = Nics || Cached.Witness;
  if (IsPinned && Witness === Cached.Witness) return Profile;
  if (!IsPinned) {
    Logger.log(
      `Firmware machine id is now readable; pinning it to this identity (${Profile.UUID}). ` +
        'The UUID is unchanged.'
    );
  }
  return {
    ...Profile,
    Identity: { ...Cached, Witness, PinnedSource: 'firmware', PinnedWitness: Live.Witness },
  };
}

// Decide whether the cached UUID still belongs to THIS machine.
//
// A cached UUID alone cannot be trusted: a Clonezilla image carries the source
// machine's Profile.json, so the clone would happily reuse its identity. We
// therefore also store the evidence ("Witness") the UUID was derived from and
// re-check it against live hardware on every boot.
//
// Returns the profile as it should be: the very same object when it stands.
function JudgeIdentity(Profile: ClientProfile, Live: ResolvedIdentity): ClientProfile {
  const Cached = Profile.Identity;

  // Never destroy a working identity because a probe hiccuped.
  if (Live.Source === 'random' && Cached && Profile.UUID) {
    Logger.warn('Could not resolve hardware identity this boot; keeping the cached UUID.');
    return Profile;
  }

  // Legacy profile (pre-hardware-identity). Adopt the hardware UUID. The client
  // will present as unknown to the server, which replies Unadopt, and main.ts
  // drops it back into the pending-adoption list. That one-time re-adopt is the
  // intended migration -- do not pre-empt it by clearing Adopted here.
  if (!Cached || !Cached.Source) {
    Logger.warn(
      `Migrating legacy profile to a hardware-derived UUID (${Profile.UUID} -> ${Live.UUID}). ` +
        'This client will need to be re-adopted once.'
    );
    return Rederived(Profile, Live);
  }

  // A random identity has no evidence of its own. Keep the UUID (changing it
  // would unadopt the client) but pin the first real evidence seen for this
  // machine, so a later clone of this disk is still caught.
  if (Cached.Source === 'random') {
    return Live.Source === 'random' ? Profile : JudgePinnedRandom(Profile, Cached, Live);
  }

  if (IsMacSource(Cached.Source) && Live.Source === 'firmware') {
    return JudgeFirmwareForNicIdentity(Profile, { ...Cached, Source: Cached.Source }, Live);
  }

  if (Cached.Source === 'firmware' && Live.Source === 'firmware') {
    if (Cached.Witness === Live.Witness && Profile.UUID === Live.UUID) return Profile;
    Logger.warn(
      'Firmware machine id differs from the one this profile was built on ' +
        '(disk clone or motherboard swap); re-deriving identity.'
    );
    return Rederived(Profile, Live);
  }

  // Physical MACs, or a virtual machine's NIC addresses: the same overlap rule.
  if (IsMacSource(Cached.Source) && Cached.Source === Live.Source) {
    // Any shared NIC means this is still the same machine -- a dock or USB NIC
    // was just added or removed. Re-deriving on every set change would make the
    // client unadopt itself whenever someone plugged in a dock, so we keep the
    // UUID and refresh the witness. A clone shares no NIC with its source, so
    // it still falls through to re-derivation below. A card that is built in but
    // not in use this time counts, and stays remembered.
    const Cards = HardwareIdentityManager.WithCardsNotInUse(Cached.Witness, Live.Witness);
    if (MacSetsOverlap(Cached.Witness, Cards)) {
      if (Cached.Witness === Cards) return Profile;
      Logger.log('MAC set changed but still overlaps; keeping UUID, refreshing witness.');
      // With a pinned firmware id, if it has one: only the cards have changed.
      return {
        ...Profile,
        Identity: { ...Cached, ...BuildIdentityBlock({ ...Live, Witness: Cards }) },
      };
    }

    Logger.warn(
      'No overlap with the MAC set this profile was built on (disk clone or NIC swap); ' +
        're-deriving identity.'
    );
    return Rederived(Profile, Live);
  }

  // Firmware -> MAC (firmware became unreadable), or anything else unexpected.
  // Keep the cached UUID rather than churn identity on a degraded probe.
  if (Cached.Source === 'firmware' && Live.Source !== 'firmware') {
    Logger.warn('Firmware machine id is no longer readable; keeping the cached UUID.');
    return Profile;
  }

  return Profile;
}

// Profile.json as it is now, or null when it cannot be used as a profile.
function ReadProfileFile(): ClientProfile | null {
  try {
    const Parsed: unknown = JSON.parse(ReadTextFileSync(ProfilePath));
    // Profile.json is this module's own file (WriteProfileFile), so its fields
    // are taken as written; a damaged one fails the UUID check and is reset, as
    // it always has been.
    const Profile = IsRecord(Parsed) ? (Parsed as ClientProfile) : null;
    return Profile?.UUID?.length ? Profile : null;
  } catch (Err) {
    // A truncated/corrupt profile used to throw straight out of GetProfile and
    // take the app down with it.
    Logger.error('Profile.json is unreadable.', Err);
    return null;
  }
}

// The profile, rewritten only when its identity actually changed.
async function ReconcileIdentity(Profile: ClientProfile): Promise<ClientProfile> {
  const Live = await HardwareIdentityManager.Resolve();
  const Judged = JudgeIdentity(Profile, Live);
  if (Judged.UUID === Profile.UUID) {
    if (Judged !== Profile) WriteProfileFile(Judged);
    return Judged;
  }

  // A UUID is never replaced on the strength of an answer the firmware had no
  // time to give: it is asked again, with the time that needs. The profile may
  // have been written in the meantime, so it is read again too.
  const Sure = await HardwareIdentityManager.Resolve({ ForNewIdentity: true });
  const Current = ReadProfileFile() ?? Profile;
  // The firmware knows this identity but is silent: kept, as one made from the
  // firmware is.
  if (Sure.Source !== 'firmware' && Current.Identity?.PinnedSource === 'firmware') return Current;
  const Decided = JudgeIdentity(Current, Sure);
  if (Decided !== Current) WriteProfileFile(Decided);
  return Decided;
}

export const Manager = {
  async GetProfile(): Promise<ResolvedClientProfile> {
    AppDataManager.Initialize();
    if (!fs.existsSync(ProfilePath)) {
      Logger.log('Profile.json does not exist.');
      const Identity = await HardwareIdentityManager.Resolve({ ForNewIdentity: true });
      const NewProfile: ClientProfile = {
        UUID: Identity.UUID,
        Adopted: false,
        Identity: BuildIdentityBlock(Identity),
      };
      WriteProfileFile(NewProfile);
      BroadcastManager.emit('ProfileUpdated', NewProfile);
      Logger.log('Default Profile.json created.');
    }

    // The first look at the hardware takes a while. It is waited for before the
    // profile is read, so that what is judged is the profile as it is then.
    await HardwareIdentityManager.Resolve();
    let Profile = ReadProfileFile();
    if (!Profile) {
      Logger.error('Profile.json cannot be used; resetting it.');
      await Manager.ForceResetProfile();
      Profile = JSON.parse(ReadTextFileSync(ProfilePath)) as ClientProfile;
    }

    Profile = await ReconcileIdentity(Profile);
    Profile = StripLegacyManualServer(Profile);
    Logger.log('Profile Generated');
    // The self-heal above (ForceResetProfile + re-read) guarantees a UUID, which
    // ClientProfile cannot express because raw Profile.json may lack one.
    return AttachManualServer(Profile) as ResolvedClientProfile;
  },

  /**
   * Give the firmware the time to answer after a first look that did not wait
   * for it, and judge the profile by that. For the background, once per run:
   * a start does not wait for this, but a copy of another machine's disk goes by
   * that machine's UUID until the firmware has answered. Resolves true when the
   * profile has another UUID because of it.
   */
  async SettleIdentity(): Promise<boolean> {
    const { UUID } = await Manager.GetProfile();
    await HardwareIdentityManager.Resolve({ ForNewIdentity: true });
    const Settled = await Manager.GetProfile();
    if (Settled.UUID === UUID) return false;
    BroadcastManager.emit('ProfileUpdated', Settled);
    return true;
  },

  async ForceResetProfile(): Promise<void> {
    // The manual server is in a file of its own, which is not damaged. Without it
    // a client on another subnet could not find its server again.
    await WriteFreshProfile(true);
    Logger.log('Profile.json overwritten');
  },

  async Adopt(
    IP: string,
    Port: number,
    Options: { ServerIdentity?: string | null } = {}
  ): Promise<void> {
    const Profile = await Manager.GetProfile();
    const ServerIdentity = ReadIdentityToken(Options) || null;

    const NewProfile: ClientProfile = {
      UUID: Profile.UUID,
      Adopted: true,
      ...(ServerIdentity ? { ServerIdentityLock: ServerIdentity } : {}),
      Server: {
        IP: IP,
        Port: Port,
        AdoptionTime: Date.now(),
        ...(ServerIdentity ? { ServerIdentity } : {}),
      },
    };
    const Written = WriteProfile(NewProfile, Profile);
    Logger.log('Profile updated with adoption details.');
    BroadcastManager.emit('ProfileUpdated', AttachManualServer(Written));
    return;
  },

  async UpdateServerEndpoint(IP: string, Port: number): Promise<void> {
    const Profile = await Manager.GetProfile();
    if (!Profile || !Profile.Adopted || !Profile.Server) {
      return;
    }

    const CurrentIP = Profile.Server.IP;
    const CurrentPort = Profile.Server.Port;
    if (CurrentIP === IP && CurrentPort === Port) {
      return;
    }

    const NewProfile: ClientProfile = {
      UUID: Profile.UUID,
      Adopted: true,
      Server: {
        IP,
        Port,
        AdoptionTime: Profile.Server.AdoptionTime || Date.now(),
        LastRecoveredAt: Date.now(),
        ...(Profile.Server && Profile.Server.ServerIdentity
          ? { ServerIdentity: Profile.Server.ServerIdentity }
          : {}),
      },
    };

    const Written = WriteProfile(NewProfile, Profile);
    Logger.log(`Profile server endpoint updated to ${IP}:${Port}`);
    BroadcastManager.emit('ProfileUpdated', AttachManualServer(Written));
  },

  async ResetAdoption(): Promise<void> {
    const Profile = await Manager.GetProfile();
    const ExistingServerIdentity =
      Profile &&
      Profile.Server &&
      typeof Profile.Server.ServerIdentity === 'string' &&
      Profile.Server.ServerIdentity.trim()
        ? Profile.Server.ServerIdentity.trim()
        : Profile &&
            typeof Profile.ServerIdentityLock === 'string' &&
            Profile.ServerIdentityLock.trim()
          ? Profile.ServerIdentityLock.trim()
          : null;
    const NewProfile: ClientProfile = {
      UUID: Profile.UUID,
      Adopted: false,
      ...(ExistingServerIdentity ? { ServerIdentityLock: ExistingServerIdentity } : {}),
    };
    const Written = WriteProfile(NewProfile, Profile);
    Logger.log('Reset adoption state to pending.');
    BroadcastManager.emit('ProfileUpdated', AttachManualServer(Written));
    return;
  },

  // Persist an operator-defined server endpoint. Bypasses mDNS discovery so the
  // agent can adopt against / recover to a server on a different VLAN/subnet.
  async SetManualServer(Host: unknown, Port: unknown): Promise<ManualServer> {
    const ManualServer = NormalizeManualServer(Host, Port);
    if (!ManualServer) {
      throw new Error(
        'Invalid manual server endpoint. Provide a host and a port between 1 and 65535.'
      );
    }
    const Profile = await Manager.GetProfile();
    WriteManualServerToDisk(ManualServer);
    Logger.log(`Manual server endpoint set to ${ManualServer.Host}:${ManualServer.Port}`);
    BroadcastManager.emit('ProfileUpdated', { ...Profile, ManualServer });
    return ManualServer;
  },

  // Remove the operator-defined server endpoint and fall back to mDNS discovery.
  async ClearManualServer(): Promise<void> {
    const Profile = await Manager.GetProfile();
    if (!Profile.ManualServer) return;
    DeleteManualServerFromDisk();
    const NewProfile: ClientProfile = { ...Profile };
    delete NewProfile.ManualServer;
    Logger.log('Manual server endpoint cleared; reverting to automatic discovery.');
    BroadcastManager.emit('ProfileUpdated', NewProfile);
    return;
  },

  // Return the sanitized manual server endpoint, or null when not configured.
  async GetManualServer(): Promise<ManualServer | null> {
    return ReadManualServerFromDisk();
  },

  async ResetProfileToFactoryDefaults(): Promise<void> {
    const NewProfile = await WriteFreshProfile();
    Logger.log('Profile reset to factory defaults.');
    BroadcastManager.emit('ProfileUpdated', NewProfile);
    return;
  },
};
