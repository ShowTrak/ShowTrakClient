// What can be answered at once: what is in a folder, another name for this, open that.
import fs from 'fs';
import path from 'path';
import type {
  FileDrive,
  FileEntry,
  FileListing,
  FileNames,
  FilePlace,
  FilePlaceKind,
  FilePlaces,
  FilePlatform,
  FileReply,
  FileRequest,
} from '@showtrak/protocol';
import { FileRefused } from './agent';
import { AskEither, HasHelper, Own } from './reach';

/** One message carries at most 1 MB. A listing that is longer comes in several. */
const PAGE_CHARS = 200_000;
/** Listings that are still being fetched, or compared with. */
const KEEP_LISTINGS = 4;

const PLATFORMS: Partial<Record<NodeJS.Platform, FilePlatform>> = {
  win32: 'windows',
  darwin: 'macos',
};

const PLACES: [FilePlaceKind, string][] = [
  ['home', 'Home'],
  ['desktop', 'Desktop'],
  ['documents', 'Documents'],
  ['downloads', 'Downloads'],
  ['pictures', 'Pictures'],
  ['music', 'Music'],
  ['videos', process.platform === 'darwin' ? 'Movies' : 'Videos'],
];

interface Listed {
  stamp: string;
  same?: true;
  entries: FileEntry[];
  writable: boolean;
  free: number | null;
}

const Listings: { Path: string; Listed: Listed }[] = [];

function Places(): FilePlace[] {
  const { app } = require('electron') as typeof import('electron');
  const Found: FilePlace[] = [];
  for (const [Kind, Name] of PLACES) {
    try {
      const Path = app.getPath(Kind);
      // Without such a folder, Linux names the home folder again.
      if (Found.some((Place) => Place.Path === Path) || !fs.existsSync(Path)) continue;
      Found.push({ Kind, Name, Path });
    } catch {
      // This system has none.
    }
  }
  return Found;
}

async function GetPlaces(): Promise<FilePlaces> {
  const { drives } = await Own.Ask<{ drives: FileDrive[] }>('drives', {}).Answer;
  return {
    Ok: true,
    Platform: PLATFORMS[process.platform] ?? 'linux',
    Folders: Places(),
    Drives: drives,
  };
}

/** `C:\Show\..` as `C:\`, and a drive's own folder as such. */
function Whole(Path: unknown): string {
  if (typeof Path !== 'string' || !path.isAbsolute(Path) || Path.includes('\0')) {
    throw new FileRefused('failed', 'That is not a whole path');
  }
  const Resolved = path.resolve(Path);
  // On Windows `/Show` is on whichever drive this app was started from.
  if (process.platform === 'win32' && !/^(?:[a-z]:|\\\\)/i.test(Path)) {
    throw new FileRefused('failed', 'That is not a whole path');
  }
  return Resolved;
}

function Page(Path: string, Listed: Listed, From: number): FileListing {
  let To = From;
  for (let Chars = 0; To < Listed.entries.length && Chars < PAGE_CHARS; To += 1) {
    Chars += 40 + (Listed.entries[To]?.[0].length ?? 0);
  }
  return {
    Ok: true,
    Path,
    Separator: path.sep,
    Stamp: Listed.stamp,
    Entries: Listed.entries.slice(From, To),
    Next: To < Listed.entries.length ? To : null,
    Writable: Listed.writable,
    Free: Listed.free,
  };
}

async function List(Request: FileRequest & { Op: 'list' }): Promise<FileListing> {
  const Path = Whole(Request.Path);
  if (Request.From) {
    const Known = Listings.find(
      ({ Path: Of, Listed }) => Of === Path && Listed.stamp === Request.Unless
    );
    if (!Known) throw new FileRefused('failed', 'The folder changed meanwhile');
    return Page(Path, Known.Listed, Request.From);
  }
  const { Answer, ByHelper } = await AskEither<Listed>('list', {
    path: Path,
    unless: Request.Unless,
  });
  if (Answer.same) {
    const Nothing = { ...Answer, entries: [], writable: false, free: null };
    return { ...Page(Path, Nothing, 0), Same: true };
  }
  if (!ByHelper && HasHelper()) {
    // Not for this user, and all the same within reach.
    Answer.writable = true;
    for (const Entry of Answer.entries) Entry[4] = Entry[4].replace('x', 'a');
  }
  const First = Page(Path, Answer, 0);
  if (First.Next !== null) {
    Listings.unshift({ Path, Listed: Answer });
    Listings.length = Math.min(Listings.length, KEEP_LISTINGS);
  }
  return First;
}

async function Open(Path: string, Shows: boolean): Promise<void> {
  const { shell } = require('electron') as typeof import('electron');
  if (!fs.existsSync(Path)) {
    // What this user may not see looks the same as what is not there.
    const { Answer } = await AskEither<{ names: string[] }>('exists', {
      folder: path.dirname(Path),
      names: [path.basename(Path)],
    });
    throw Answer.names.length
      ? new FileRefused('denied', 'Whoever is signed in on the client may not open it')
      : new FileRefused('missing', 'It is no longer there');
  }
  // See ../FileTransfer/when-done.
  if (Shows && process.platform !== 'linux') {
    shell.showItemInFolder(Path);
    return;
  }
  const Failed = await shell.openPath(Shows ? path.dirname(Path) : Path);
  if (Failed) throw new FileRefused('failed', 'The client has no program that opens it');
}

export async function Answer(Request: FileRequest): Promise<FileReply> {
  switch (Request.Op) {
    case 'places':
      return await GetPlaces();
    case 'list':
      return await List(Request);
    case 'exists': {
      const Fields = { folder: Whole(Request.Folder), names: Request.Names };
      const { Answer } = await AskEither<{ names: string[] }>('exists', Fields);
      return { Ok: true, Names: Answer.names } satisfies FileNames;
    }
    case 'make': {
      const Fields = { folder: Whole(Request.Folder), name: Request.Name };
      const { Answer } = await AskEither<{ path: string }>('make', Fields);
      return { Ok: true, Path: Answer.path };
    }
    case 'rename': {
      const Fields = { path: Whole(Request.Path), name: Request.Name };
      const { Answer } = await AskEither<{ path: string }>('rename', Fields);
      return { Ok: true, Path: Answer.path };
    }
    case 'open':
    case 'show': {
      const Path = Whole(Request.Path);
      await Open(Path, Request.Op === 'show');
      return { Ok: true, Path };
    }
    default:
      throw new FileRefused('failed', 'Update ShowTrak Client on this machine');
  }
}

export function ForgetListings(): void {
  Listings.length = 0;
}
