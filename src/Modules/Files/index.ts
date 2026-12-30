// The files of this machine, for the Files tab of ShowTrak Server: looking through them,
// and working with them where they are. What comes and goes are transfers
// (../FileTransfer), with the purpose `files`.
//
// Only over an encrypted connection, and only while File Management is allowed here. The
// work is done by a program that is started for it (./agent), as this user, and through
// the administrator helper where this user may not and there is one (./reach).
import type {
  FileJobProgress,
  FileJobRequest,
  FileJobStartResult,
  FileRefusal,
  FileReply,
  FileRequest,
} from '@showtrak/protocol';
import { Preference } from '../FileTransfer/preference';
import { FindProgram } from '../RemoteDesktop/program';
import { ErrorMessage } from '../Utils';
import { FileRefused } from './agent';
import { CancelAllJobs, CancelJob, ReportJobsTo, StartJob } from './jobs';
import { CloseAgents } from './reach';
import { Answer, ForgetListings } from './requests';

const NOT_ALLOWED: FileRefusal = {
  Ok: false,
  Code: 'denied',
  Error: 'This client does not allow it',
};

function Refusal(Err: unknown): FileRefusal {
  const Code = Err instanceof FileRefused && Err.Code !== 'cancelled' ? Err.Code : 'failed';
  return { Ok: false, Code, Error: ErrorMessage(Err, 'It could not be done') };
}

export const Manager = {
  /** Whether the server may look through the files, on a connection like this. */
  IsAvailable(Encrypted: boolean): boolean {
    return Encrypted && Preference.IsAllowed() && FindProgram() !== null;
  },

  async Request(Request: FileRequest, Encrypted: boolean): Promise<FileReply> {
    if (!Manager.IsAvailable(Encrypted)) return NOT_ALLOWED;
    try {
      return await Answer(Request);
    } catch (Err) {
      return Refusal(Err);
    }
  },

  StartJob(Request: FileJobRequest, Encrypted: boolean): FileJobStartResult {
    if (!Manager.IsAvailable(Encrypted)) return NOT_ALLOWED;
    try {
      StartJob(Request);
      return { Ok: true };
    } catch (Err) {
      return Refusal(Err);
    }
  },

  CancelJob,

  /** Where to say how far the jobs are, or null when nobody is there. */
  ReportJobsTo(Sink: ((Progress: FileJobProgress) => void) | null): void {
    ReportJobsTo(Sink);
  },

  /** What is allowed has changed. */
  Recheck(): void {
    if (!Preference.IsAllowed()) Manager.Close();
  },

  /** End all of it: the app is quitting, or this machine has no server any more. */
  Close(): void {
    CancelAllJobs();
    ForgetListings();
    CloseAgents();
  },
};
