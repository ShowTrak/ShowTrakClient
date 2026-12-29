// Remote Desktop (see ../RemoteDesktop) on the server's connection. Only the
// asking travels here: the pictures of a session, and the input for it, have a
// connection of their own, so that a large frame on a slow link cannot hold up
// this one and make the client look offline.
import type { RemoteDesktopOpenResult, RemoteDesktopStillResult } from '@showtrak/protocol';
import { Manager as RemoteDesktop } from '../RemoteDesktop';
import { ErrorMessage } from '../Utils';
import type { Connection } from './state';

/** Register the server's requests. Answers what tells it what this machine offers. */
export function RegisterRemoteDesktop(Ctx: Connection): { ReportRemoteDesktop: () => void } {
  const { Socket: ActiveSocket, Secure, Trust, IP, Port, IsCurrent } = Ctx;

  ActiveSocket.on('RemoteDesktopOpen', (Request, Callback) => {
    let Result: RemoteDesktopOpenResult;
    try {
      Result = RemoteDesktop.Open(
        Request,
        { Address: IP, Port, Certificate: Secure && Trust ? Trust.Certificate : null },
        {
          Exit: (SessionID, Info) => {
            if (ActiveSocket.connected) ActiveSocket.emit('RemoteDesktopExit', SessionID, Info);
          },
        }
      );
    } catch (Err) {
      Result = { Ok: false, Error: ErrorMessage(Err, 'The screen could not be shown') };
    }
    if (typeof Callback === 'function') Callback(Result);
  });
  ActiveSocket.on('RemoteDesktopClose', (SessionID) => RemoteDesktop.Close(SessionID));
  ActiveSocket.on('RemoteDesktopStill', (Request, Callback) => {
    if (typeof Callback !== 'function') return;
    RemoteDesktop.Still(Request, Secure).then(Callback, (Err: unknown) => {
      const Refused: RemoteDesktopStillResult = {
        Ok: false,
        Error: ErrorMessage(Err, 'The screen could not be captured'),
      };
      Callback(Refused);
    });
  });

  return {
    ReportRemoteDesktop: () => {
      if (!IsCurrent() || !ActiveSocket.connected) return;
      ActiveSocket.emit('RemoteDesktopAvailability', RemoteDesktop.Availability(Secure));
    },
  };
}
