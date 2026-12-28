import { io } from 'socket.io-client';

import type { SecureTransportOffer } from '@showtrak/protocol';

import type { ShowTrakSocket } from '../../types/socket';
import { CreateLogger } from '../Logger';
import { Config } from '../Config';
import { Manager as OSManager } from '../OS';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ProfileManager } from '../ProfileManager';
import { Manager as ServerTrust } from '../ServerTrust';
import { HandleIdentifyRequests } from '../IdentifyOverlay/requests';
import { ReadIdentityToken } from '../Utils';

const Logger = CreateLogger('AdoptionClient');

let Socket: ShowTrakSocket | null = null;
let adoptionHeartbeatInterval: NodeJS.Timeout | null = null;

// How long the adopting server gets to answer over TLS (see Adopt).
const TLS_PROBE_TIMEOUT_MS = 3000;

// Failed connections in a row before the server is taken to be gone from there,
// as MainClient counts them for an adopted client.
const UNREACHABLE_AFTER_FAILURES = 3;

// When the identify overlay is dismissed locally (esc/click) while this client
// is still pending adoption, notify the server so it clears identify state.
// Guarded for unit tests that provide a partial BroadcastManager mock.
if (BroadcastManager && typeof BroadcastManager.on === 'function') {
  BroadcastManager.on('IdentifyStoppedByUser', () => {
    if (Socket && Socket.connected) Socket.emit('IdentifyStopped');
  });
}

function clearHeartbeatInterval(): void {
  if (adoptionHeartbeatInterval) {
    clearInterval(adoptionHeartbeatInterval);
    adoptionHeartbeatInterval = null;
  }
}

/**
 * A server that encrypts sends its certificate with the adoption, so the first
 * adopted connection is already over TLS. A pin left from a previous adoption is
 * replaced, or dropped when this server offers none: it may be a different one. If
 * it is the same server, by its certificate, the client keeps the key that server
 * has on record for it: with encryption required a new one would be refused.
 *
 * In use only once the server has answered with it, as MainClient does: a pinned
 * client never goes back to plain HTTP by itself, so behind something that lets
 * no TLS through it would never be seen again. Not answered, it is adopted over
 * plain HTTP, where the server's offer is tried again. Until then nothing is
 * thrown away: a check that is cut short leaves the pin, and the key, as they were.
 */
async function PinAdoptingServer(
  IP: string,
  Port: number,
  Offer: SecureTransportOffer | null | undefined,
  ServerIdentity: string | null,
  Superseded: () => boolean
): Promise<void> {
  const Trust = ServerTrust.Prepare(Offer, { ServerIdentity });
  if (!Trust) {
    ServerTrust.Clear();
    return;
  }
  const Answers = await ServerTrust.Probe(IP, Port, Trust, TLS_PROBE_TIMEOUT_MS);
  if (Superseded()) return;
  if (Answers) {
    ServerTrust.Save(Trust);
    Logger.log("Pinned the adopting server's certificate");
    return;
  }
  Logger.warn(
    'The adopting server offered an encrypted connection but did not answer one; starting on plain HTTP'
  );
  const Existing = ServerTrust.Get();
  if (Existing && ServerTrust.SameCertificate(Existing.Certificate, Trust.Certificate)) {
    // Set aside, not dropped: its key is the one this server knows.
    ServerTrust.Suspend();
  } else {
    ServerTrust.Clear();
  }
}

export const Manager = {
  async Terminate(): Promise<void> {
    clearHeartbeatInterval();
    if (Socket) {
      Socket.disconnect();
      Socket = null;
      Logger.log('AdoptionClientManager terminated.');
    } else {
      Logger.log('No active socket to terminate.');
    }
  },

  async Init(
    UUID: string,
    IP: string,
    Port: number,
    Options: {
      ServerIdentity?: string | null;
      /** Called on every failed connection from the third in a row. */
      OnUnreachable?: () => void;
    } = {}
  ): Promise<void> {
    const BootTime = Date.now();
    const ServerIdentity = ReadIdentityToken(Options) || null;
    clearHeartbeatInterval();

    if (Socket) Socket.disconnect();

    const ThisSocket: ShowTrakSocket = io(`http://${IP}:${Port}`, {
      autoConnect: true,
      transports: ['websocket'],
      query: {
        UUID: UUID,
        Adopted: false,
      },
    });
    Socket = ThisSocket;

    let FailuresInARow = 0;
    // Example: Listen for connection
    Socket.on('connect', async () => {
      FailuresInARow = 0;
      Logger.log('Connected to host and advertised for adoption. UUID:', UUID);
      await SendAdoptionHeartbeat();
    });

    async function SendAdoptionHeartbeat(): Promise<void> {
      if (!Socket || !Socket.connected) return;
      Socket.emit('AdoptionHeartbeat', {
        BootTime: BootTime,
        Hostname: OSManager.Hostname,
        OperatingSystem: OSManager.OperatingSystem,
        Version: Config.Application.Version,
        ...(ServerIdentity ? { ServerIdentity } : {}),
      });
      return;
    }

    adoptionHeartbeatInterval = setInterval(SendAdoptionHeartbeat, 10000);

    Socket.on('disconnect', () => {
      Logger.log('Disconnected from server');
      BroadcastManager.emit('HideIdentifyOverlay');
    });

    Socket.on('connect_error', () => {
      // Ensure identify overlay is never left open during transient failures.
      BroadcastManager.emit('HideIdentifyOverlay');
      FailuresInARow += 1;
      if (FailuresInARow >= UNREACHABLE_AFTER_FAILURES && Socket === ThisSocket) {
        Options.OnUnreachable?.();
      }
    });

    let Adopting = false;
    Socket.on('Adopt', async (Info) => {
      Logger.log('Adopt command received');
      // Said again while the first is being acted on.
      if (Adopting) return;
      Adopting = true;
      try {
        // Another server, or none, was settled on meanwhile.
        const Superseded = () => Socket !== ThisSocket;
        await PinAdoptingServer(IP, Port, Info && Info.Secure, ServerIdentity, Superseded);
        if (Superseded()) return;
        await ProfileManager.Adopt(IP, Port, { ServerIdentity });
        BroadcastManager.emit('ReinitializeService');
      } catch (Err) {
        // The profile could not be written, say. Tried again when the server next
        // says it: when the operator adopts it again, or on another connection.
        Adopting = false;
        Logger.error('Could not take up the adoption:', Err);
      }
    });

    // Identify mode also works before adoption so an operator can locate a
    // freshly-discovered machine from the DISCOVER lane.
    HandleIdentifyRequests(Socket);
  },
};
