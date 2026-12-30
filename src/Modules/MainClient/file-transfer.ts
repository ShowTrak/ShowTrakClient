// File transfers (see ../FileTransfer) and looking through the files of this machine (see
// ../Files) on the server's connection. Of a transfer only the asking travels here: the
// files have a connection of their own.
import type { FileTransferStartResult } from '@showtrak/protocol';
import { Manager as FileTransfer } from '../FileTransfer';
import { Manager as Files } from '../Files';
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

  ActiveSocket.on('FileRequest', (Request, Callback) => {
    if (typeof Callback !== 'function') return;
    void Files.Request(Request, Secure).then(Callback);
  });
  ActiveSocket.on('FileJobStart', (Request, Callback) => {
    const Result = Files.StartJob(Request, Secure);
    if (typeof Callback === 'function') Callback(Result);
  });
  ActiveSocket.on('FileJobCancel', (JobID) => Files.CancelJob(JobID));

  return {
    ReportFileTransfer: () => {
      if (!IsCurrent() || !ActiveSocket.connected) return;
      Files.ReportJobsTo((Progress) => {
        if (IsCurrent() && ActiveSocket.connected) ActiveSocket.emit('FileJobProgress', Progress);
      });
      ActiveSocket.emit('FileTransferAvailability', FileTransfer.Availability(Secure));
    },
  };
}
