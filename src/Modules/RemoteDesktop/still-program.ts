// The small pictures of a wall of screens, taken by the native program
// (`showtrak-desktop stills`; Windows, macOS, and Linux on X11).
//
// Electron can only capture every monitor as a whole, each time, also when nothing
// has changed since. The program asks the system first and captures nothing then,
// which on most screens is most of the time.
//
// It is started for the first picture, kept while pictures are asked for, and gone
// a while after the last one. Whenever it cannot do it, the answer is null and the
// picture is taken the other way (./still): where it is missing, on graphics that
// refuse it, or while Windows shows its lock screen.
import type { spawn as SpawnFunction } from 'child_process';

import { CreateLineReader, EncodeLine, type Bounds } from './wire';

/** Nobody asked for this long: the wall is closed. The server asks every 30 s at least. */
const IDLE_MS = 90_000;
/** A picture that takes longer than this is not coming. */
const ANSWER_MS = 5_000;
/** How long everything goes the other way after it failed. */
const PAUSE_MS = 10_000;
// A picture is the longest line there is, a third longer than its bytes.
const MAX_LINE_CHARS = 16 * 1024 * 1024;

export interface StillAsk {
  Bounds: Bounds;
  Width: number;
  Height: number;
  Quality: number;
  /** The `Hash` of the picture that is already there. */
  Since: string | null;
}

export interface ProgramStill {
  Hash: string;
  /** Null when it is the one that is already there. */
  Image: Buffer | null;
  Width: number;
  Height: number;
}

export interface StillProgramOptions {
  FindProgram: () => string | null;
  Spawn: typeof SpawnFunction;
  Log: (Message: string) => void;
}

export interface StillProgram {
  Take(Ask: StillAsk): Promise<ProgramStill | null>;
  End(): void;
}

/** What it says, as far as it can be relied on. */
interface Answer {
  t: string;
  id?: unknown;
  tag?: unknown;
  width?: unknown;
  height?: unknown;
  jpeg?: unknown;
  error?: unknown;
}

function Read({ tag, width, height, jpeg }: Answer): ProgramStill | null {
  if (typeof tag !== 'string' || typeof width !== 'number' || typeof height !== 'number') {
    return null;
  }
  const Image = typeof jpeg === 'string' ? Buffer.from(jpeg, 'base64') : null;
  return { Hash: tag, Image, Width: width, Height: height };
}

export function CreateStillProgram(Options: StillProgramOptions): StillProgram {
  let Child: ReturnType<typeof SpawnFunction> | null = null;
  // The one being waited for. There is never another: see CreateQueue in ./still.
  let Waiting: { ID: number; Settle: (Answer: Answer | null) => void } | null = null;
  let LastID = 0;
  let PausedUntil = 0;
  let LastProblem = '';
  let Idle: NodeJS.Timeout | undefined;

  const Forget = (): void => {
    clearTimeout(Idle);
    Child = null;
    Waiting?.Settle(null);
  };

  const End = (): void => {
    // It ends when its input does.
    Child?.stdin?.end();
    Forget();
  };

  /** Leave it alone for a moment. The same reason is only logged once. */
  const Pause = (Why: string): null => {
    PausedUntil = Date.now() + PAUSE_MS;
    if (Why !== LastProblem) Options.Log(`Small pictures are taken the slower way (${Why})`);
    LastProblem = Why;
    return null;
  };

  const Start = (): boolean => {
    const Program = Options.FindProgram();
    if (!Program) return false;
    const Mine = Options.Spawn(Program, ['stills'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    Child = Mine;
    Mine.stdin?.on('error', () => {});
    Mine.stdout?.on(
      'data',
      CreateLineReader((Message: Answer) => {
        if (Waiting && Message.id === Waiting.ID) Waiting.Settle(Message);
      }, MAX_LINE_CHARS)
    );
    let Said = '';
    Mine.stderr?.on('data', (Chunk: Buffer) => (Said = `${Said}${Chunk}`.slice(-300)));
    const Lost = (Why: string): void => {
      // Ended from here, or another one has been started since.
      if (Child !== Mine) return;
      Pause(Said.trim() || Why);
      Forget();
    };
    Mine.once('error', (Err) => Lost(Err.message));
    Mine.once('close', (Code) => Lost(`exit code ${Code}`));
    return true;
  };

  const AskFor = (Ask: StillAsk): Promise<Answer | null> =>
    new Promise((Resolve) => {
      const ID = ++LastID;
      const Limit = setTimeout(() => {
        Pause('no answer');
        Child?.kill();
        Forget();
      }, ANSWER_MS);
      Waiting = {
        ID,
        Settle: (Answer) => {
          clearTimeout(Limit);
          Waiting = null;
          Resolve(Answer);
        },
      };
      Child?.stdin?.write(
        EncodeLine({
          t: 'still',
          id: ID,
          bounds: Ask.Bounds,
          width: Ask.Width,
          height: Ask.Height,
          quality: Ask.Quality,
          since: Ask.Since,
        })
      );
    });

  return {
    async Take(Ask) {
      if (Date.now() < PausedUntil) return null;
      if (!Child && !Start()) return null;
      clearTimeout(Idle);
      const Answer = await AskFor(Ask);
      if (Child) Idle = setTimeout(End, IDLE_MS).unref();
      if (!Answer) return null;
      const Still = Answer.t === 'picture' ? Read(Answer) : null;
      if (!Still) return Pause(typeof Answer.error === 'string' ? Answer.error : 'no picture');
      LastProblem = '';
      return Still;
    },
    End,
  };
}
