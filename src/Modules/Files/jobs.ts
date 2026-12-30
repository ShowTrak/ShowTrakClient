// What takes a while: copying, moving and deleting on this machine.
//
// A job goes on when the connection to the server is lost, and says how it stands as soon
// as there is one again.
import path from 'path';
import type { FileJobID, FileJobProgress, FileJobRequest } from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { ErrorMessage } from '../Utils';
import { FileRefused, type Question } from './agent';
import { AgentFor, HasHelper, Own } from './reach';

const Logger = CreateLogger('Files');

const MAX_JOBS = 20;
/** How long one that is over can still be asked about, by a server that was away. */
const KEEP_MS = 10 * 60_000;
const MAX_PROBLEMS = 20;

interface Job {
  Request: FileJobRequest;
  Progress: FileJobProgress;
  Cancelled: boolean;
  Question: Question<unknown> | null;
}

const Jobs = new Map<FileJobID, Job>();
let Tell: ((Progress: FileJobProgress) => void) | null = null;

/** The part of a job the program counts. */
type Counted = Pick<FileJobProgress, 'Total' | 'DoneBytes' | 'DoneFiles' | 'Failed' | 'Problems'>;

function Say(Job: Job, Change: Partial<FileJobProgress>): void {
  Object.assign(Job.Progress, Change);
  Tell?.(Job.Progress);
}

/** Where to say how far they are: the connection there is now. Said at once of each. */
export function ReportJobsTo(Sink: ((Progress: FileJobProgress) => void) | null): void {
  Tell = Sink;
  for (const { Progress } of Jobs.values()) Tell?.(Progress);
}

function Check(Job: Job): void {
  if (Job.Cancelled) throw new FileRefused('cancelled', 'It was cancelled');
}

async function RunAgent(Job: Job, Op: string, Fields: Record<string, unknown>): Promise<Counted> {
  const { Action, Paths, Folder } = Job.Request;
  const Agent = await AgentFor(Action === 'copy' ? 'read' : Action, Paths, Folder);
  Check(Job);
  const Question = Agent.Ask<Counted>(Op, Fields, (Progress: Partial<FileJobProgress>) =>
    Say(Job, Progress)
  );
  Job.Question = Question;
  return await Question.Answer;
}

/**
 * To the bin of whoever is signed in. What cannot go there stays where it is, and is
 * asked about again. What nobody here may delete is not.
 *
 * Nothing may be asked on this screen: Electron does on Windows (administrator rights, a
 * file in use), so there it is the program that does it.
 */
async function Bin(Job: Job): Promise<Partial<FileJobProgress>> {
  const Paths = Job.Request.Paths.map((Path) => path.resolve(Path));
  const { never, denied, ...Done } =
    process.platform === 'win32' ? await BinOnWindows(Job, Paths) : await BinHere(Job, Paths);
  if (HasHelper()) never.push(...denied);
  else {
    Done.Failed += denied.length;
    Done.Problems.push(
      ...denied
        .slice(0, MAX_PROBLEMS)
        .map((Path) => ({ Path: path.basename(Path), Error: 'Permission denied' }))
    );
  }
  return { ...Done, ...(never.length ? { NotBinned: never } : {}) };
}

type Binned = Pick<FileJobProgress, 'DoneFiles' | 'Failed' | 'Problems'> & {
  never: string[];
  denied: string[];
};

async function BinOnWindows(Job: Job, Paths: string[]): Promise<Binned> {
  Job.Question = Own.Ask<Binned>('bin', { paths: Paths }, (Progress: Partial<FileJobProgress>) =>
    Say(Job, Progress)
  );
  return await (Job.Question.Answer as Promise<Binned>);
}

async function BinHere(Job: Job, Paths: string[]): Promise<Binned> {
  const { shell } = require('electron') as typeof import('electron');
  const Done: Binned = { DoneFiles: 0, Failed: 0, Problems: [], never: [], denied: [] };
  const Total = { Files: Paths.length, Folders: 0, Bytes: 0 };
  for (const [Index, Path] of Paths.entries()) {
    Check(Job);
    try {
      await shell.trashItem(Path);
      Done.DoneFiles += 1;
    } catch {
      const { reaches } = await Own.Ask<{ reaches: boolean }>('reach', {
        paths: [Path],
        for: 'delete',
      }).Answer;
      (reaches ? Done.never : Done.denied).push(Path);
    }
    Say(Job, { Total, DoneFiles: Index + 1 });
  }
  return Done;
}

async function Work(Job: Job): Promise<Partial<FileJobProgress>> {
  const { Action, Paths, Folder, Conflicts, Forever } = Job.Request;
  if (Action !== 'delete') {
    return await RunAgent(Job, Action, { paths: Paths, folder: Folder, conflicts: Conflicts });
  }
  return Forever ? await RunAgent(Job, 'delete', { paths: Paths }) : await Bin(Job);
}

const IsPath = (Value: unknown) => typeof Value === 'string' && path.isAbsolute(Value);

export function StartJob(Request: FileJobRequest): void {
  const { JobID, Action, Paths, Folder } = Request;
  const Goes = Action === 'copy' || Action === 'move';
  if (
    typeof JobID !== 'string' ||
    !JobID ||
    !(Goes || Action === 'delete') ||
    !Array.isArray(Paths) ||
    !Paths.length ||
    !Paths.every(IsPath) ||
    (Goes && !IsPath(Folder))
  ) {
    throw new FileRefused('failed', 'That cannot be done');
  }
  if (Jobs.has(JobID)) return;
  if (
    [...Jobs.values()].filter(({ Progress }) => Progress.State === 'running').length >= MAX_JOBS
  ) {
    throw new FileRefused('failed', 'Too much is under way on this client');
  }
  const Job: Job = {
    Request,
    Progress: {
      JobID,
      State: 'running',
      Total: { Files: 0, Folders: 0, Bytes: 0 },
      DoneBytes: 0,
      DoneFiles: 0,
      Failed: 0,
      Problems: [],
      Error: null,
    },
    Cancelled: false,
    Question: null,
  };
  Jobs.set(JobID, Job);
  Logger.log(`Files: ${Action} started (${Paths.length})`);
  // Not before the server has heard that it started.
  setImmediate(() => {
    Work(Job)
      .then((Done) => Say(Job, { ...Done, State: 'done' }))
      .catch((Err: unknown) => {
        const IsCancelled = Err instanceof FileRefused && Err.Code === 'cancelled';
        const Error = ErrorMessage(Err, 'It could not be done');
        Say(Job, { State: 'failed', Error, ...(IsCancelled ? { Cancelled: true } : {}) });
      })
      .finally(() => {
        const { State, Failed, Error: Why } = Job.Progress;
        Logger.log(
          `Files: ${Action} ${State}${Failed ? `, ${Failed} failed` : ''}${Why ? `: ${Why}` : ''}`
        );
        setTimeout(() => Jobs.delete(JobID), KEEP_MS).unref();
      });
  });
}

export function CancelJob(JobID: FileJobID): void {
  const Job = Jobs.get(JobID);
  if (Job?.Progress.State !== 'running') return;
  Job.Cancelled = true;
  Job.Question?.Cancel();
}

export function CancelAllJobs(): void {
  for (const JobID of Jobs.keys()) CancelJob(JobID);
}
