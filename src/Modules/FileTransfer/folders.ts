// The folders macOS keeps from every app until somebody at the machine says yes, one
// question each. They are asked for when File Management is switched on, by looking into
// them once: later nobody may be there to answer. Loaded on first use, on macOS only.
import fs from 'fs';
import path from 'path';
import { app, shell } from 'electron';
import type { ProtectedFolder } from '@showtrak/protocol/client';
import { ErrorMessage } from '../Utils';
import { CreateLogger } from '../Logger';

const Logger = CreateLogger('FileTransfer');

const FOLDERS: [ProtectedFolder, 'desktop' | 'documents' | 'downloads'][] = [
  ['Desktop', 'desktop'],
  ['Documents', 'documents'],
  ['Downloads', 'downloads'],
];
const PAGE = 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders';

/** One look at a time: each waits for macOS, on one of the few threads that read files here. */
let Looking: Promise<unknown> = Promise.resolve();

/** Whether macOS lets this app see what is in a folder. It may ask first, and waits. */
async function CanLookInto(Folder: string): Promise<boolean> {
  try {
    const Dir = await fs.promises.opendir(Folder);
    try {
      await Dir.read();
    } finally {
      await Dir.close();
    }
    return true;
  } catch (Err) {
    // Not one that is missing, or whose own rights are in the way.
    return (Err as NodeJS.ErrnoException).code !== 'EPERM';
  }
}

/** Other disks, shares and cloud drives. macOS asks once for each kind. */
async function OtherPlaces(): Promise<string[]> {
  const Found: string[] = [];
  for (const Parent of ['/Volumes', path.join(app.getPath('home'), 'Library', 'CloudStorage')]) {
    const Names = await fs.promises.readdir(Parent).catch(() => []);
    // One with a dot belongs to the system.
    Found.push(
      ...Names.filter((Name) => !Name.startsWith('.')).map((Name) => path.join(Parent, Name))
    );
  }
  return Found;
}

/** Have macOS ask for everything it has not been asked for. */
export function AskForFolders(IsWanted: () => boolean): void {
  const Ask = async () => {
    const Places = FOLDERS.map(([, Name]) => app.getPath(Name));
    for (const Place of [...Places, ...(await OtherPlaces())]) {
      if (!IsWanted()) return;
      await CanLookInto(Place);
    }
  };
  Looking = Looking.then(Ask).catch((Err: unknown) => {
    Logger.warn('Could not ask macOS for the folders:', ErrorMessage(Err));
  });
}

/** Which folders were refused, once every question is answered. */
export function BlockedFolders(IsWanted: () => boolean): Promise<ProtectedFolder[]> {
  const Look = async () => {
    const Blocked: ProtectedFolder[] = [];
    for (const [Name, Place] of FOLDERS) {
      if (!IsWanted()) return [];
      if (!(await CanLookInto(app.getPath(Place)))) Blocked.push(Name);
    }
    return Blocked;
  };
  const Answer = Looking.then(Look);
  Looking = Answer.catch(() => {});
  return Answer;
}

/** Where macOS is told otherwise: once refused, it never asks again. */
export async function OpenFolderPage(): Promise<void> {
  await shell.openExternal(PAGE);
}
