// Files that come and go by themselves, over ../FileTransfer: into which folder, and
// from where. Where this user may not write or read, the administrator helper carries
// them the last or the first part of the way, over a temporary folder of this user's.
import path from 'path';
import type { FileConflicts, FileTransferProblem } from '@showtrak/protocol';
import type { FileDestination, FileManifest } from '@showtrak/protocol/file-transfer';
import { ErrorMessage } from '../Utils';
import type { Question } from './agent';
import { Administrator, AgentFor, HasHelper, Own } from './reach';

const APP_NAME = 'ShowTrak';

const Engine = () =>
  require('@showtrak/protocol/file-transfer') as typeof import('@showtrak/protocol/file-transfer');

interface Carried {
  Failed: number;
  Problems: FileTransferProblem[];
}

function ByHelper(Folder: string, Conflicts: FileConflicts): FileDestination {
  const { FileProblem, TemporaryPlace } = Engine();
  const Between = TemporaryPlace(APP_NAME);
  return {
    Disk: Between.Disk,
    Open: () => Between.Open(),
    async Keep() {
      const From = Between.Path ?? '';
      const Names = await (await import('fs/promises')).readdir(From);
      const { Problems } = await Administrator.Ask<Carried>('move', {
        paths: Names.map((Name) => path.join(From, Name)),
        folder: Folder,
        conflicts: Conflicts,
        fresh: true,
      }).Answer.catch((Err: unknown) => {
        throw new FileProblem(ErrorMessage(Err, 'It could not be put there'));
      });
      await Between.Discard();
      return Problems;
    },
    Discard: () => Between.Discard(),
  };
}

/** The folder what arrives goes in. */
export function PlaceIn(Folder: string, Conflicts: FileConflicts): FileDestination {
  const Direct = Engine().FolderPlace(APP_NAME, Folder, Conflicts);
  if (!HasHelper()) return Direct;
  const Fields = { path: Folder };
  const Chosen = Own.Ask<{ writable: boolean }>('writable', Fields).Answer.then(
    ({ writable }) => (writable ? Direct : ByHelper(Folder, Conflicts)),
    () => Direct
  );
  return {
    Disk: Chosen.then(({ Disk }) => Disk),
    Open: async () => (await Chosen).Open(),
    Keep: async () => (await Chosen).Keep(),
    Discard: async () => (await Chosen).Discard(),
  };
}

export interface Sending {
  Manifest: Promise<FileManifest>;
  /** The transfer is over: what was only made for it goes. */
  Done(): void;
}

/** What is to be sent, from wherever it is. */
export function SendFrom(Paths: string[]): Sending {
  const { ScanSources, TemporaryPlace } = Engine();
  const Between = TemporaryPlace(APP_NAME);
  let Copying: Question<Carried> | null = null;
  let IsOver = false;
  const Prepare = async (): Promise<FileManifest> => {
    if ((await AgentFor('read', Paths)) === Own || IsOver) return await ScanSources(Paths);
    const Folder = await Between.Open();
    Copying = Administrator.Ask<Carried>('copy', { paths: Paths, folder: Folder });
    const { Failed, Problems } = await Copying.Answer;
    const Copies = Paths.map((Path) => path.join(Folder, path.basename(Path)));
    const Manifest = await ScanSources(Copies);
    return {
      ...Manifest,
      Failed: Manifest.Failed + Failed,
      Problems: [...Problems, ...Manifest.Problems],
    };
  };
  const Manifest = Prepare();
  return {
    Manifest,
    Done: () => {
      IsOver = true;
      Copying?.Cancel();
      void Manifest.catch(() => undefined).then(() => Between.Discard().catch(() => undefined));
    },
  };
}
