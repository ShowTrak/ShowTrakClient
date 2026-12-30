// What the broker hands back for something the helper starts: a process, for
// the script runner, or a pseudo-terminal, for the Live Terminal. Each is
// asked of the helper once it has connected, and answers as the real thing
// would.
import { EventEmitter } from 'events';

import type { ElevatedProcess, ElevatedPty, PtyRequest, SpawnRequest } from './broker';
import { Connected, NoteWork, Send, type BrokerState, type Connection } from './broker-connection';
import type { FromHelper, ToHelper } from './wire';

function CleanEnvironment(Env: NodeJS.ProcessEnv | Record<string, string>): Record<string, string> {
  const Result: Record<string, string> = {};
  for (const [Name, Value] of Object.entries(Env)) {
    if (typeof Value === 'string') Result[Name] = Value;
  }
  return Result;
}

export function SpawnPipe(State: BrokerState, Request: SpawnRequest): ElevatedProcess {
  const ID = State.nextID++;
  const Child = new EventEmitter() as ElevatedProcess;
  Child.stdout = new EventEmitter();
  Child.stderr = new EventEmitter();
  Child.pid = undefined;
  Child.exitCode = null;
  Child.signalCode = null;
  let Target: Connection | null = null;
  let Over = false;
  // What was said before the helper was there to pass it on.
  let Early: ToHelper[] | null = [];

  const Tell = (Message: ToHelper): void => {
    if (Over) return;
    if (Early) Early.push(Message);
    else if (Target) Send(Target, Message);
  };
  Child.Say = (Data) => Tell({ T: 'input', ID, Data });
  Child.EndInput = () => Tell({ T: 'end', ID });

  const Finish = (): void => {
    Over = true;
    if (Target) {
      Target.Handlers.delete(ID);
      NoteWork(State, Target);
    }
  };

  Child.kill = (Signal?: NodeJS.Signals): boolean => {
    if (Over) return false;
    if (!Target) {
      // Asked to stop before the helper had even been asked to start it
      // (the helper itself may still be starting): it is never started.
      // Whoever stopped it has moved on, and a run reported as stopped
      // must not begin afterwards, as administrator, with nobody waiting.
      Over = true;
      Child.signalCode = Signal ?? 'SIGTERM';
      setImmediate(() => {
        Child.emit('exit', null, Child.signalCode);
        Child.emit('close', null, Child.signalCode);
      });
      return true;
    }
    Send(Target, { T: 'kill', ID, ...(Signal ? { Signal } : {}) });
    return true;
  };

  Connected(State)
    .then((Current) => {
      if (Over) return;
      Target = Current;
      Current.Handlers.set(ID, {
        Message(Message: FromHelper): void {
          if (Over) return;
          switch (Message.T) {
            case 'started':
              Child.pid = Message.Pid ?? undefined;
              Child.emit('spawn');
              return;
            case 'data': {
              const Stream = Message.S === 'e' ? Child.stderr : Child.stdout;
              Stream.emit('data', Buffer.from(Message.D, 'base64'));
              return;
            }
            case 'exit':
              Child.exitCode = Message.Code;
              Child.signalCode =
                typeof Message.Signal === 'string' ? (Message.Signal as NodeJS.Signals) : null;
              Child.emit('exit', Child.exitCode, Child.signalCode);
              return;
            case 'close':
              Finish();
              Child.emit('close', Message.Code, Message.Signal);
              return;
            case 'error':
              Finish();
              Child.emit('error', new Error(Message.Message));
              return;
          }
        },
        Lost(Why: string): void {
          if (Over) return;
          Over = true;
          Child.emit('error', new Error(Why));
        },
      });
      NoteWork(State, Current);
      Send(Current, {
        T: 'spawn',
        ID,
        Kind: 'pipe',
        File: Request.File,
        Args: Request.Args,
        ...(Request.Verbatim ? { Verbatim: true } : {}),
        ...(Request.Listens ? { Listens: true } : {}),
        Cwd: Request.Cwd,
        Env: CleanEnvironment(Request.Env),
      });
      for (const Message of Early ?? []) Send(Current, Message);
      Early = null;
    })
    .catch((Err: unknown) => {
      if (Over) return;
      Over = true;
      Child.emit('error', Err instanceof Error ? Err : new Error(String(Err)));
    });

  return Child;
}

export function SpawnPty(State: BrokerState, Request: PtyRequest): ElevatedPty {
  const ID = State.nextID++;
  let Target: Connection | null = null;
  let Over = false;
  let DataListener: ((Data: string) => void) | null = null;
  let ExitListener: ((Event: { exitCode: number; signal?: number }) => void) | null = null;
  // What arrives before anybody is listening is kept: the first thing a
  // shell prints is its prompt.
  let EarlyData = '';
  let EarlyExit: { exitCode: number; signal?: number } | null = null;

  const Tell = (Message: ToHelper): void => {
    if (Target && !Over) Send(Target, Message);
  };
  const Forget = (): void => {
    if (!Target) return;
    Target.Handlers.delete(ID);
    NoteWork(State, Target);
  };
  const Exit = (Event: { exitCode: number; signal?: number }): void => {
    if (Over) return;
    Over = true;
    Forget();
    if (ExitListener) ExitListener(Event);
    else EarlyExit = Event;
  };

  const Started = Connected(State).then(
    (Current) =>
      new Promise<void>((Resolve, Reject) => {
        Target = Current;
        let Running = false;
        Current.Handlers.set(ID, {
          Message(Message: FromHelper): void {
            switch (Message.T) {
              case 'started':
                Running = true;
                Resolve();
                return;
              case 'data':
                if (DataListener) DataListener(Message.D);
                else EarlyData += Message.D;
                return;
              case 'exit':
                Exit({
                  exitCode: typeof Message.Code === 'number' ? Message.Code : 0,
                  ...(typeof Message.Signal === 'number' ? { signal: Message.Signal } : {}),
                });
                return;
              case 'error':
                Over = true;
                Forget();
                Reject(new Error(Message.Message));
                return;
            }
          },
          Lost(Why: string): void {
            if (!Running) {
              Over = true;
              Reject(new Error(Why));
              return;
            }
            Exit({ exitCode: 1 });
          },
        });
        NoteWork(State, Current);
        Send(Current, {
          T: 'spawn',
          ID,
          Kind: 'pty',
          File: Request.File,
          Args: Request.Args,
          Cwd: Request.Cwd,
          Env: CleanEnvironment(Request.Env),
          Cols: Request.Cols,
          Rows: Request.Rows,
        });
      })
  );
  // Whoever opened it is told through `Started`; nothing else may throw.
  Started.catch(() => {});

  return {
    Started,
    onData(Listener: (Data: string) => void): void {
      DataListener = Listener;
      if (EarlyData.length > 0) {
        const Kept = EarlyData;
        EarlyData = '';
        Listener(Kept);
      }
    },
    onExit(Listener: (Event: { exitCode: number; signal?: number }) => void): void {
      ExitListener = Listener;
      if (EarlyExit) Listener(EarlyExit);
    },
    write: (Data: string) => Tell({ T: 'input', ID, Data }),
    resize: (Cols: number, Rows: number) => Tell({ T: 'resize', ID, Cols, Rows }),
    pause: () => Tell({ T: 'pause', ID }),
    resume: () => Tell({ T: 'resume', ID }),
    kill: (Signal?: string) => Tell({ T: 'kill', ID, ...(Signal ? { Signal } : {}) }),
  };
}
