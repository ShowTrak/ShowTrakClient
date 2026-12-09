import { io } from 'socket.io-client';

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
    Options: { ServerIdentity?: string | null } = {}
  ): Promise<void> {
    const BootTime = Date.now();
    const ServerIdentity = ReadIdentityToken(Options) || null;
    clearHeartbeatInterval();

    if (Socket) Socket.disconnect();

    Socket = io(`http://${IP}:${Port}`, {
      autoConnect: true,
      transports: ['websocket'],
      query: {
        UUID: UUID,
        Adopted: false,
      },
    });

    // Example: Listen for connection
    Socket.on('connect', async () => {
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
    });

    Socket.on('Adopt', async (Info) => {
      Logger.log('Adopt command received');
      // A server that encrypts sends its certificate with the adoption, so the
      // first adopted connection is already over TLS. Anything left from a
      // previous adoption goes first: this may be a different server.
      ServerTrust.Clear();
      if (Info && Info.Secure && ServerTrust.Pin(Info.Secure, { ServerIdentity })) {
        Logger.log("Pinned the adopting server's certificate");
      }
      await ProfileManager.Adopt(IP, Port, { ServerIdentity });
      BroadcastManager.emit('ReinitializeService');
    });

    // Identify mode also works before adoption so an operator can locate a
    // freshly-discovered machine from the DISCOVER lane.
    HandleIdentifyRequests(Socket);
  },
};
