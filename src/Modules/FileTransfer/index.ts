// File transfers with the server: files and folders streamed in either direction, on a
// connection of their own (docs/file-transfer.md in the shared protocol, which also has
// the code that does the work).
//
// Nothing here knows what a transfer is for. A feature that wants files moved adds its
// purpose, and says when it may be used and in which direction; without one, this client
// takes part in nothing. Remote Desktop's (./purposes) is the first: files dropped on
// this machine's screen go to a temporary folder and are shown in the file browser.
//
// A transfer outlives the connection it was asked on: when the network drops, the server
// asks again for the same one, and it goes on from where it was.
import path from 'path';
import type {
  FileTransferAvailability,
  FileTransferDirection,
  FileTransferID,
  FileTransferPurpose,
  FileTransferStartRequest,
  FileTransferStartResult,
  FileTransferWhenDone,
} from '@showtrak/protocol';
import type {
  FileDestination,
  FileReceiver,
  FileSender,
  TransferHooks,
  TransferOutcome,
} from '@showtrak/protocol/file-transfer';
import { Manager as Files } from '../Files';
import { CreateLogger } from '../Logger';
import { PinnedTls } from '../ServerTrust/pinned-tls';
import { ErrorMessage } from '../Utils';
import { Preference } from './preference';

const Logger = CreateLogger('FileTransfer');

/** The temporary folder's name starts with this. The server has another. */
const APP_NAME = 'ShowTrak';
const MAX_TRANSFERS = 8;
// The server asks again for ten minutes. After that nobody is coming: neither to go on,
// nor to hear that everything arrived, when it was that word that got lost.
const PATIENCE_MS = 12 * 60_000;

const DIRECTIONS: readonly FileTransferDirection[] = ['to-client', 'to-server'];
const WHEN_DONE: readonly unknown[] = ['reveal', 'open', 'nothing'];

/** Whether a purpose may be used now, in this direction, on a connection like this. */
export type Permission = (Direction: FileTransferDirection, Encrypted: boolean) => boolean;

/** The connection a request came on. */
export interface Endpoint {
  Address: string;
  Port: number;
  /** The certificate it is held to, or null on one that is not encrypted. */
  Certificate: string | null;
}

interface Transfer {
  Purpose: FileTransferPurpose;
  Direction: FileTransferDirection;
  Work: FileReceiver | FileSender;
  Over: boolean;
  /** Gives up on a server that does not come back, or forgets one that is over. */
  Timer: NodeJS.Timeout | null;
  /** Making its connection. */
  Dialling: AbortController | null;
}

const Purposes = new Map<FileTransferPurpose, Permission>();
const Transfers = new Map<FileTransferID, Transfer>();

/** Loaded with the first transfer: a client nobody sends anything to never does. */
const Engine = () =>
  require('@showtrak/protocol/file-transfer') as typeof import('@showtrak/protocol/file-transfer');

const IsAllowed = (Purpose: FileTransferPurpose, Direction: FileTransferDirection, On: boolean) =>
  On && Preference.IsAllowed() && Purposes.get(Purpose)?.(Direction, On) === true;

function SetTimer(ID: FileTransferID, Entry: Transfer, Ms: number, Then: () => void): void {
  if (Entry.Timer) clearTimeout(Entry.Timer);
  Entry.Timer = setTimeout(() => {
    if (Transfers.get(ID) === Entry) Then();
  }, Ms);
  Entry.Timer.unref();
}

function WaitForServer(ID: FileTransferID, Entry: Transfer): void {
  SetTimer(ID, Entry, PATIENCE_MS, () => Entry.Work.Stop('lost', 'The server did not come back'));
}

function Describe(Outcome: TransferOutcome): string {
  if (!Outcome.Ok) return `ended (${Outcome.Code}): ${Outcome.Error}`;
  const { Files, Bytes, Failed } = Outcome.Result;
  return `completed: ${Files} files, ${Bytes} bytes${Failed ? `, ${Failed} failed` : ''}`;
}

/** Hooks that keep the record of a transfer; `Then` is for what comes of it. */
function HooksFor(ID: FileTransferID, Then?: (Outcome: TransferOutcome) => void): TransferHooks {
  return {
    OnDetached: () => {
      const Entry = Transfers.get(ID);
      if (!Entry || Entry.Over) return;
      Logger.warn('The connection of a file transfer was lost; waiting for the server');
      WaitForServer(ID, Entry);
    },
    OnEnd: (Outcome) => {
      Logger.log(`File transfer ${Describe(Outcome)}`);
      const Entry = Transfers.get(ID);
      if (Entry) {
        Entry.Over = true;
        Entry.Dialling?.abort();
        SetTimer(ID, Entry, PATIENCE_MS, () => Transfers.delete(ID));
      }
      Then?.(Outcome);
    },
  };
}

function Receive(
  ID: FileTransferID,
  WhenDone: FileTransferWhenDone,
  Place: FileDestination
): FileReceiver {
  const { FileReceiver } = Engine();
  const Receiver: FileReceiver = new FileReceiver(
    Place,
    HooksFor(ID, (Outcome) => {
      if (!Outcome.Ok || !(Outcome.Result.Files || Outcome.Result.Folders)) return;
      const { Show } = require('./when-done') as typeof import('./when-done');
      Show(WhenDone, Receiver.Received).catch((Err: unknown) =>
        Logger.warn('What was received could not be shown:', ErrorMessage(Err, 'unknown'))
      );
    })
  );
  return Receiver;
}

/** The folder that was asked for, or a temporary one that the transfer has to itself. */
function PlaceFor({ Purpose, Folder, Conflicts }: FileTransferStartRequest): FileDestination {
  if (Folder === undefined) return Engine().TemporaryPlace(APP_NAME);
  // Only who may look through the files may say where something goes.
  if (Purpose !== 'files' || typeof Folder !== 'string' || !path.isAbsolute(Folder)) {
    throw new Error('Files cannot be put there.');
  }
  const { PlaceIn } = require('../Files/carry') as typeof import('../Files/carry');
  return PlaceIn(path.resolve(Folder), Conflicts === 'replace' ? 'replace' : 'keep-both');
}

function Send(ID: FileTransferID, Purpose: FileTransferPurpose, Sources: string[]): FileSender {
  const { FileSender, ScanSources } = Engine();
  if (Purpose !== 'files') return new FileSender(ScanSources(Sources), HooksFor(ID));
  const { SendFrom } = require('../Files/carry') as typeof import('../Files/carry');
  const { Manifest, Done } = SendFrom(Sources.map((Source) => path.resolve(Source)));
  return new FileSender(Manifest, HooksFor(ID, Done));
}

function Begin(Request: FileTransferStartRequest): Transfer {
  const { TransferID, Purpose, Direction } = Request;
  let Work: Transfer['Work'];
  if (Direction === 'to-client') {
    const WhenDone = Request.WhenDone ?? 'nothing';
    if (!WHEN_DONE.includes(WhenDone)) throw new Error('That cannot be done with files.');
    Work = Receive(TransferID, WhenDone, PlaceFor(Request));
  } else {
    const Sources: unknown = Request.Sources;
    const Usable = (Source: unknown) => typeof Source === 'string' && path.isAbsolute(Source);
    if (!Array.isArray(Sources) || !Sources.length || !Sources.every(Usable)) {
      throw new Error('There is nothing to send.');
    }
    Work = Send(TransferID, Purpose, Sources as string[]);
  }
  return { Purpose, Direction, Work, Over: false, Timer: null, Dialling: null };
}

async function Connect(Entry: Transfer, Token: string, To: Endpoint): Promise<void> {
  Entry.Dialling?.abort();
  const Dialling = new AbortController();
  Entry.Dialling = Dialling;
  try {
    const Stream = await Engine().DialFileStream({
      Address: To.Address,
      Port: To.Port,
      Token,
      Tls: PinnedTls(To.Certificate ?? ''),
      Signal: Dialling.signal,
    });
    if (Dialling.signal.aborted) {
      Stream.destroy();
      return;
    }
    if (Entry.Timer && !Entry.Over) clearTimeout(Entry.Timer);
    Entry.Work.Attach(Stream);
  } catch (Err) {
    if (Dialling.signal.aborted) return;
    // The server notices that nobody came, and asks again.
    Logger.warn('Could not connect for a file transfer:', ErrorMessage(Err, 'unknown'));
  } finally {
    if (Entry.Dialling === Dialling) Entry.Dialling = null;
  }
}

export const Manager = {
  /** Let a feature use transfers. `Allows` is asked every time. */
  AddPurpose(Purpose: FileTransferPurpose, Allows: Permission): void {
    Purposes.set(Purpose, Allows);
  },

  /** What to tell the server this machine takes part in, on this connection. */
  Availability(Encrypted: boolean): FileTransferAvailability {
    if (!Preference.IsAllowed()) return { Disabled: true, Offers: [] };
    const Browse = Files.IsAvailable(Encrypted) ? { Browse: true as const } : null;
    const Offers = [...Purposes.keys()].map((Purpose) => ({
      Purpose,
      Directions: DIRECTIONS.filter((Direction) => IsAllowed(Purpose, Direction, Encrypted)),
    }));
    return { Offers: Offers.filter(({ Directions }) => Directions.length), ...Browse };
  },

  /**
   * Take part in a transfer, or go on with one. Allowed or not is decided here again,
   * whatever the server was told. Answers at once; the connection follows.
   */
  Start(Request: FileTransferStartRequest, To: Endpoint): FileTransferStartResult {
    const { TransferID, Purpose, Direction, Token } = Request;
    if (typeof TransferID !== 'string' || !TransferID || typeof Token !== 'string') {
      return { Ok: false, Error: 'That is not a file transfer.', Final: true };
    }
    if (!IsAllowed(Purpose, Direction, !!To.Certificate)) {
      Transfers.get(TransferID)?.Work.Stop('refused', 'This client does not allow it any more');
      return { Ok: false, Error: 'This client does not allow it.', Final: true };
    }
    let Entry = Transfers.get(TransferID);
    if (!Entry) {
      if (Request.Resume) {
        return { Ok: false, Error: 'ShowTrak Client was restarted.', Final: true };
      }
      if ([...Transfers.values()].filter(({ Over }) => !Over).length >= MAX_TRANSFERS) {
        return { Ok: false, Error: 'Too many file transfers at once.', Final: true };
      }
      try {
        Entry = Begin(Request);
      } catch (Err) {
        return { Ok: false, Error: ErrorMessage(Err, 'It could not start.'), Final: true };
      }
      Transfers.set(TransferID, Entry);
      Logger.log(`File transfer started (${Purpose}, ${Direction})`);
    }
    if (!Entry.Over) WaitForServer(TransferID, Entry);
    void Connect(Entry, Token, To);
    return { Ok: true };
  },

  /** The server does not want it any more. What arrived of it goes. */
  Cancel(TransferID: FileTransferID): void {
    Transfers.get(TransferID)?.Work.Stop('cancelled', 'It was cancelled');
  },

  /** What is allowed has changed: a transfer that is not any more ends. */
  Recheck(): void {
    for (const { Purpose, Direction, Work, Over } of Transfers.values()) {
      if (!Over && !IsAllowed(Purpose, Direction, true)) {
        Work.Stop('refused', 'This client does not allow it any more');
      }
    }
  },

  /** End all of them: the app is quitting, or this machine has no server any more. */
  CloseAll(Why = 'ShowTrak Client was closed'): void {
    for (const { Work } of Transfers.values()) Work.Stop('failed', Why);
  },

  /** Remove what an earlier run was still receiving when it was cut off. */
  ClearAbandoned(): void {
    const Look = async () => {
      if ([...Transfers.values()].some(({ Over }) => !Over)) return;
      const Removed = await Engine().ClearAbandonedTransfers(APP_NAME);
      if (Removed) Logger.log(`Removed ${Removed} incomplete file transfer(s)`);
    };
    Look().catch((Err: unknown) =>
      Logger.warn('Could not look for incomplete file transfers:', ErrorMessage(Err, 'unknown'))
    );
  },
};
