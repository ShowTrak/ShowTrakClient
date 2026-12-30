// File transfers (see ../FileTransfer) on the server's connection. Only the asking
// travels here: the files have a connection of their own.
import type { FileTransferStartResult } from '@showtrak/protocol';
import { Manager as FileTransfer } from '../FileTransfer';
import { ErrorMessage } from '../Utils';
import type { Connection } from './state';

/** Register the server's requests. Answers what tells it what this machine takes part in. */
export function RegisterFileTransfer(Ctx: Connection): { ReportFileTransfer: () => void } {
  const { Socket: ActiveSocket, Secure, Trust, IP, Port, IsCurrent } = Ctx;

  ActiveSocket.on('FileTransferStart', (Request, Callback) => {
    let Result: FileTransferStartResult;
    try {
      Result = FileTransfer.Start(Request, {
        Address: IP,
        Port,
        Certificate: Secure && Trust ? Trust.Certificate : null,
      });
    } catch (Err) {
      Result = { Ok: false, Error: ErrorMessage(Err, 'It could not start.'), Final: true };
    }
    if (typeof Callback === 'function') Callback(Result);
  });
  ActiveSocket.on('FileTransferCancel', (TransferID) => FileTransfer.Cancel(TransferID));

  return {
    ReportFileTransfer: () => {
      if (!IsCurrent() || !ActiveSocket.connected) return;
      ActiveSocket.emit('FileTransferAvailability', FileTransfer.Availability(Secure));
    },
  };
}
