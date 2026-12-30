// The program that looks through the files of this machine and works with them
// (native/remote-desktop, `showtrak-desktop files`), and how it is spoken to.
//
// Started with the first question and ended when nobody has asked anything for a while:
// a client whose files nobody looks at has nothing of this running.
import type { EventEmitter } from 'events';
import { StringDecoder } from 'string_decoder';
import type { FileFailure } from '@showtrak/protocol';

const IDLE_MS = 60_000;

/** A program that listens, started by this app or by its administrator helper. */
export interface AgentProcess extends EventEmitter {
  stdout: EventEmitter | null;
  Say(Text: string): void;
  EndInput(): void;
}

/** What could not be done, and why. */
export class FileRefused extends Error {
  constructor(
    readonly Code: FileFailure | 'cancelled',
    Message: string
  ) {
    super(Message);
  }
}

export interface Question<T> {
  Answer: Promise<T>;
  /** It is not wanted any more. The answer is then that it was cancelled. */
  Cancel(): void;
}

interface Pending {
  Resolve(Value: unknown): void;
  Reject(Err: Error): void;
  OnProgress?: (Progress: unknown) => void;
}

interface Said {
  id?: number;
  ok?: unknown;
  error?: { code: FileFailure | 'cancelled'; message: string };
  progress?: unknown;
}

export class FileAgent {
  readonly #Start: () => AgentProcess;
  #Process: AgentProcess | null = null;
  readonly #Pending = new Map<number, Pending>();
  #NextID = 1;
  #Idle: NodeJS.Timeout | null = null;

  constructor(Start: () => AgentProcess) {
    this.#Start = Start;
  }

  get IsRunning(): boolean {
    return this.#Process !== null;
  }

  Ask<T>(
    Op: string,
    Fields: Record<string, unknown>,
    OnProgress?: (Progress: never) => void
  ): Question<T> {
    const id = this.#NextID++;
    const Answer = new Promise<T>((Resolve, Reject) => {
      this.#Pending.set(id, {
        Resolve: Resolve as (Value: unknown) => void,
        Reject,
        OnProgress: OnProgress as Pending['OnProgress'],
      });
      if (this.#Idle) clearTimeout(this.#Idle);
      this.#Idle = null;
      try {
        this.#Process ??= this.#Launch();
        this.#Process.Say(`${JSON.stringify({ ...Fields, id, op: Op })}\n`);
      } catch (Err) {
        this.#Settle(id)?.Reject(Err as Error);
      }
    });
    return {
      Answer,
      Cancel: () => this.#Process?.Say(`${JSON.stringify({ op: 'cancel', id })}\n`),
    };
  }

  /** Let it go. What is under way in it ends. */
  Close(): void {
    if (this.#Idle) clearTimeout(this.#Idle);
    this.#Idle = null;
    this.#Process?.EndInput();
    this.#Process = null;
    this.#FailAll('The client stopped it');
  }

  #Launch(): AgentProcess {
    const Process = this.#Start();
    const Over = () => {
      if (this.#Process !== Process) return;
      this.#Process = null;
      this.#FailAll('The files of this client cannot be reached');
    };
    const Decoder = new StringDecoder('utf8');
    // Pieces, and not one text that grows: a long listing comes in very many.
    let Pieces: string[] = [];
    Process.stdout?.on('data', (Data: Buffer) => {
      const Lines = Decoder.write(Data).split('\n');
      for (const [Index, Line] of Lines.entries()) {
        Pieces.push(Line);
        if (Index === Lines.length - 1) break;
        const Whole = Pieces.join('');
        Pieces = [];
        if (this.#Process === Process) this.#Hear(Whole);
      }
    });
    Process.on('error', Over);
    Process.on('close', Over);
    return Process;
  }

  #Hear(Line: string): void {
    let Message: Said;
    try {
      Message = JSON.parse(Line) as Said;
    } catch {
      return;
    }
    const ID = Message.id ?? 0;
    if (Message.progress) {
      this.#Pending.get(ID)?.OnProgress?.(Message.progress);
    } else if (Message.error) {
      const { code, message } = Message.error;
      this.#Settle(ID)?.Reject(new FileRefused(code, message));
    } else {
      this.#Settle(ID)?.Resolve(Message.ok);
    }
  }

  #Settle(ID: number): Pending | undefined {
    const Waiting = this.#Pending.get(ID);
    this.#Pending.delete(ID);
    if (!this.#Pending.size && this.#Process) {
      this.#Idle = setTimeout(() => this.Close(), IDLE_MS);
      this.#Idle.unref();
    }
    return Waiting;
  }

  #FailAll(Why: string): void {
    for (const ID of [...this.#Pending.keys()]) {
      this.#Settle(ID)?.Reject(new FileRefused('failed', Why));
    }
  }
}
