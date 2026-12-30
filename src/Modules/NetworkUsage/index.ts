// How much ShowTrak Client itself sends and receives, for the config window's
// Network tab. (NetworkMonitor is the other thing: the machine's own network
// interfaces, reported to the server.)
//
// Node announces every client socket this process opens on a diagnostics
// channel, whatever opened it: the server connection, file transfers, script
// downloads, the update lookup. Each one already counts its own bytes, so nothing here sits in
// the path of the data, and nothing runs until somebody asks: Read() adds the
// counts up.
//
// What does not go through this process is told to Add(): the pictures of Remote
// Desktop, and an app update.
//
// What is counted is what the app hands to its connections, before encryption
// and without the headers the network adds. Not counted: looking for a server
// over mDNS (UDP), the scripts the client runs (processes of their own) and the
// administrator helper's pipe, which never leaves the machine.
import diagnostics from 'node:diagnostics_channel';
import type { Socket } from 'net';

import type { NetworkUsage } from '@showtrak/protocol/client';

const CLIENT_SOCKETS = 'net.client.socket';

/**
 * The open connections, each with what it was last said to have sent. A socket
 * counts what is still waiting to go out, and forgets that part if it is cut
 * off; a total that has been shown must not go down when that happens.
 */
const Open = new Map<Socket, number>();
// Everything the connections that have closed came to.
let Received = 0;
let Sent = 0;

function Watch(Message: unknown): void {
  const { socket: Connection } = Message as { socket: Socket };
  Connection.once('connect', () => {
    // A local pipe has no address at the other end.
    if (!Connection.remoteAddress) return;
    Open.set(Connection, 0);
    Connection.once('close', () => {
      Received += Connection.bytesRead;
      Sent += Math.max(Connection.bytesWritten, Open.get(Connection) ?? 0);
      Open.delete(Connection);
    });
  });
}

export const Manager = {
  /** Start counting. Connections opened before this are not seen. */
  Start(): void {
    diagnostics.unsubscribe(CLIENT_SOCKETS, Watch);
    diagnostics.subscribe(CLIENT_SOCKETS, Watch);
  },

  /** Count what went over a connection that is not one of this process. */
  Add(Usage: { Received?: number; Sent?: number }): void {
    const { Received: In = 0, Sent: Out = 0 } = Usage;
    if (Number.isFinite(In) && In > 0) Received += In;
    if (Number.isFinite(Out) && Out > 0) Sent += Out;
  },

  /** The totals since the app started, and when they were read. */
  Read(): NetworkUsage {
    let NowReceived = Received;
    let NowSent = Sent;
    for (const Connection of Open.keys()) {
      const { bytesRead, bytesWritten } = Connection;
      NowReceived += bytesRead;
      NowSent += bytesWritten;
      Open.set(Connection, bytesWritten);
    }
    return { At: Math.round(performance.now()), Received: NowReceived, Sent: NowSent };
  },
};
