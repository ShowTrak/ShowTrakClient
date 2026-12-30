// The native program that says when the screen changes (`showtrak-desktop watch`,
// Linux on X11), for a capture that rests while it does not
// (src/UI/js/app/lib/remote-desktop-rest.ts).
//
// Started when the screen first comes to rest, and gone with the session. When it
// is not there or stops, nothing is ever announced and so the capture never rests.
import type { spawn as SpawnFunction } from 'child_process';

import { CreateLineReader, EncodeLine, type Bounds } from '../wire';

export interface WatcherOptions {
  Bounds: Bounds;
  FindProgram: () => string | null;
  Spawn: typeof SpawnFunction;
  /** From now on the next change is announced; and there it is. */
  Tell: (What: 'watching' | 'changed') => void;
  Log: (Message: string) => void;
}

export interface Watcher {
  /** Announce the next change, once. */
  Watch(): void;
  End(): void;
}

export function CreateWatcher(Options: WatcherOptions): Watcher {
  let Child: ReturnType<typeof SpawnFunction> | null = null;
  let Over = false;

  const Start = (): void => {
    const Program = Options.FindProgram();
    if (!Program) {
      Over = true;
      return;
    }
    const Mine = Options.Spawn(Program, ['watch'], { stdio: ['pipe', 'pipe', 'pipe'] });
    Child = Mine;
    Mine.stdin?.on('error', () => {});
    Mine.stdout?.on(
      'data',
      CreateLineReader(({ t }) => {
        if (!Over && (t === 'watching' || t === 'changed')) Options.Tell(t);
      })
    );
    let Said = '';
    Mine.stderr?.on('data', (Chunk: Buffer) => (Said = `${Said}${Chunk}`.slice(-300)));
    const Lost = (Why: string): void => {
      if (Over) return;
      Over = true;
      Options.Log(`A still screen is not noticed (${Said.trim() || Why})`);
      // Whatever it was waiting for: look again.
      Options.Tell('changed');
    };
    Mine.once('error', (Err) => Lost(Err.message));
    Mine.once('close', (Code) => Lost(`exit code ${Code}`));
  };

  return {
    Watch() {
      if (!Child && !Over) Start();
      if (Over || !Child?.stdin || Child.stdin.destroyed) return;
      Child.stdin.write(EncodeLine({ t: 'watch', bounds: Options.Bounds }));
    },
    End() {
      Over = true;
      // It ends when its input does.
      Child?.stdin?.end();
    },
  };
}
