// The Live Terminal (see ../Terminal) on the server's connection, and telling
// that server what this machine offers: a terminal, and running things as
// administrator (see ../Elevation).
import type { TerminalOpenResult } from '@showtrak/protocol';
import { Manager as Terminal } from '../Terminal';
import { Manager as Elevation } from '../Elevation';
import { ErrorMessage } from '../Utils';
import type { Connection } from './state';

/** Tell the server on one connection what this machine offers. */
export interface AvailabilityReports {
  ReportTerminal: () => void;
  ReportElevation: () => void;
  ReportRemoteDesktop: () => void;
  ReportFileTransfer: () => void;
}

export function RegisterLiveTerminal(
  Ctx: Connection
): Pick<AvailabilityReports, 'ReportTerminal' | 'ReportElevation'> {
  const { Socket: ActiveSocket, Secure, IsCurrent } = Ctx;

  // --- Live Terminal (see ../Terminal) -------------------------------------
  const ReportTerminal = () => {
    if (!IsCurrent() || !ActiveSocket.connected) return;
    ActiveSocket.emit('TerminalAvailability', Terminal.Availability(Secure));
  };

  // Whether things can be run as administrator here (see ../Elevation).
  const ReportElevation = () => {
    if (!IsCurrent() || !ActiveSocket.connected) return;
    ActiveSocket.emit('ElevationAvailability', Elevation.Availability(Secure));
  };

  ActiveSocket.on('TerminalOpen', (Request, Callback) => {
    const Answer = (Result: TerminalOpenResult): void => {
      if (typeof Callback === 'function') Callback(Result);
    };
    const Refuse = (Err: unknown): void =>
      Answer({ Ok: false, Error: ErrorMessage(Err, 'The shell did not start') });
    let Result: ReturnType<typeof Terminal.Open>;
    try {
      Result = Terminal.Open(Request, Secure, {
        Output: (SessionID, Data) => {
          if (ActiveSocket.connected) ActiveSocket.emit('TerminalOutput', SessionID, Data);
        },
        Exit: (SessionID, Info) => {
          if (ActiveSocket.connected) ActiveSocket.emit('TerminalExit', SessionID, Info);
        },
      });
    } catch (Err) {
      Refuse(Err);
      return;
    }
    // Answered at once, or - for a shell the administrator helper starts -
    // once the helper has it running.
    if (Result instanceof Promise) Result.then(Answer, Refuse);
    else Answer(Result);
  });
  ActiveSocket.on('TerminalInput', (SessionID, Data) => Terminal.Input(SessionID, Data));
  ActiveSocket.on('TerminalResize', (SessionID, Cols, Rows) =>
    Terminal.Resize(SessionID, Cols, Rows)
  );
  ActiveSocket.on('TerminalAck', (SessionID, Chars) => Terminal.Ack(SessionID, Chars));
  ActiveSocket.on('TerminalClose', (SessionID) => Terminal.Close(SessionID));

  return { ReportTerminal, ReportElevation };
}
