// mDNS/Bonjour discovery of a ShowTrak server.
//
// Extracted from main.ts unchanged. Self-contained: it owns no long-lived state,
// so unlike most of what came out of main.ts it needs no accessor plumbing -
// each call sets up a browser, resolves the first usable record, and tears down.

import { promises as dns } from 'node:dns';
import { BlockList } from 'node:net';
import os from 'node:os';

import { CreateLogger } from '../Modules/Logger';
import { Manager as BonjourManager } from '../Modules/Bonjour';
import { ReadIdentityToken } from '../Modules/Utils';
import type { DiscoveredService } from '../Modules/Bonjour';

const Logger = CreateLogger('Discovery');

/** A ShowTrak server discovered over Bonjour (or configured manually). */
interface ServerCandidate {
  IP: string;
  Port: number;
  ServerIdentity: string | null;
}

// How long a server other than the preferred one is kept waiting for that one.
const PREFERRED_SERVER_WAIT_MS = 2000;
// How long an address gets to answer before the next one is tried.
const ADDRESS_TIMEOUT_MS = 1500;

function extractServerIdentityToken(Service: DiscoveredService | null | undefined): string {
  return ReadIdentityToken(Service && Service.txt ? Service.txt : null);
}

// The IPv4 addresses to try for a server, best first: the one its answer came
// from, then those in one of this machine's own subnets, then the rest. A server
// with several network cards may list them all, in any order, and only some can
// be reached from here. One whose address has changed may still list the old one.
function OrderedAddresses(Server: DiscoveredService): string[] {
  const IsIPv4 = (Address: unknown): Address is string =>
    typeof Address === 'string' && Address.includes('.');
  const Own = new BlockList();
  for (const Info of Object.values(os.networkInterfaces()).flat()) {
    if (Info?.family !== 'IPv4' || !Info.cidr) continue;
    Own.addSubnet(Info.address, Number(Info.cidr.split('/')[1]));
  }
  const Listed = (Array.isArray(Server.addresses) ? Server.addresses : []).filter(IsIPv4);
  const Source = Server.referer && Server.referer.address;
  return [
    ...new Set([
      ...(IsIPv4(Source) ? [Source] : []),
      ...Listed.filter((Address) => Own.check(Address)),
      ...Listed,
    ]),
  ];
}

// Whether a ShowTrak Server answers there. Socket.IO turns this question down in
// words of its own, without opening a session, in every version of the Server: a
// router that passes on the server's announcements does not.
async function IsServerAt(IP: string, Port: number): Promise<boolean> {
  try {
    const Answer = await fetch(`http://${IP}:${Port}/socket.io/?EIO=4&transport=none`, {
      signal: AbortSignal.timeout(ADDRESS_TIMEOUT_MS),
    });
    return (await Answer.text()).includes('Transport unknown');
  } catch {
    return false;
  }
}

// The first address that answers. When none does, the best one: whoever connects
// to it finds out, and searches again.
async function ChooseAddress(Addresses: string[], Port: number): Promise<string | null> {
  if (Addresses.length > 1) {
    for (const Address of Addresses) {
      if (await IsServerAt(Address, Port)) return Address;
      Logger.log(`The discovered server does not answer at ${Address}:${Port}`);
    }
  }
  return Addresses[0] ?? null;
}

// Resolve the first Bonjour record that looks like a usable ShowTrak server.
//
// When ExpectedServerIdentity is set, records advertising a different identity
// are skipped rather than accepted - that is what stops a recovering client
// re-homing itself onto somebody else's server on a shared network.
//
// PreferredServerIdentity is a wish: that server is taken when it answers within
// PREFERRED_SERVER_WAIT_MS of the first one that does, and else the first one.
async function discoverSingleServer(
  timeoutMs = 12000,
  Options: { ExpectedServerIdentity?: string; PreferredServerIdentity?: string } = {}
): Promise<ServerCandidate | null> {
  return new Promise((resolve) => {
    let settled = false;
    const ExpectedServerIdentity = ReadIdentityToken(Options, 'ExpectedServerIdentity');
    const PreferredServerIdentity = ReadIdentityToken(Options, 'PreferredServerIdentity');
    // The first other server to answer while the preferred one is waited for.
    let secondChoice: DiscoveredService | null = null;
    let secondChoiceTimer: NodeJS.Timeout | null = null;
    let choosing = false;
    let timeUp = false;

    const finish = async (Result: ServerCandidate | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (secondChoiceTimer) clearTimeout(secondChoiceTimer);
      try {
        await BonjourManager.Stop();
      } catch (Err) {
        Logger.debug('Bonjour stop failed while finishing discovery', String(Err));
      }
      resolve(Result || null);
    };

    const timer = setTimeout(() => {
      timeUp = true;
      if (secondChoice) void choose(secondChoice);
      else if (!choosing) void finish(null);
    }, timeoutMs);

    // Another server on the network must not end the search for ours.
    const IsExpected = (Server: DiscoveredService): boolean => {
      const ServerIdentity = extractServerIdentityToken(Server);
      if (!ExpectedServerIdentity || ServerIdentity === ExpectedServerIdentity) return true;
      Logger.warn(
        `Skipping discovered server due to identity mismatch (${ServerIdentity || 'missing'} != ${ExpectedServerIdentity})`
      );
      return false;
    };

    // Whether to end the search with this server now.
    const IsWanted = (Server: DiscoveredService): boolean => {
      if (!IsExpected(Server)) return false;
      if (!PreferredServerIdentity) return true;
      if (extractServerIdentityToken(Server) === PreferredServerIdentity) return true;
      if (!secondChoice) {
        Logger.log('Another ShowTrak Server answered; waiting a moment for the last one used');
        secondChoice = Server;
        secondChoiceTimer = setTimeout(() => void choose(Server), PREFERRED_SERVER_WAIT_MS);
      }
      return false;
    };

    const choose = async (Server: DiscoveredService): Promise<void> => {
      if (settled || choosing) return;
      choosing = true;
      try {
        let targetIP = await ChooseAddress(OrderedAddresses(Server), Server.port);
        if (!targetIP && typeof Server.host === 'string' && Server.host.length) {
          try {
            const looked = await dns.lookup(Server.host, { family: 4 });
            if (looked && looked.address) targetIP = looked.address;
          } catch (Err) {
            Logger.debug(`DNS lookup failed for ${Server.host}`, String(Err));
          }
        }
        if (!targetIP) {
          Logger.warn(
            'Bonjour service discovered but no IPv4 address resolved; skipping this record.'
          );
          if (Server === secondChoice) secondChoice = null;
          choosing = false;
          if (timeUp) await finish(null);
          return;
        }

        Logger.log(`Discovered ShowTrak Server at ${targetIP}:${Server.port}`);
        await finish({
          IP: targetIP,
          Port: Server.port,
          ServerIdentity: extractServerIdentityToken(Server) || null,
        });
      } catch (Err) {
        Logger.error('Failed to process Bonjour discovery record', Err);
        await finish(null);
      }
    };

    BonjourManager.OnFind((Server) => {
      Logger.log('Bonjour service found:', Server);
      if (IsExpected(Server)) void choose(Server);
    }, IsWanted);
  });
}

export { discoverSingleServer, extractServerIdentityToken };
export type { ServerCandidate };
