// What ShowTrak Client and its administrator helper say to each other.
//
// The helper is a second copy of this app, started by the system with
// administrator rights (see ./launcher). It connects back to a socket only this
// account can reach, and from then on does what it is asked there: start a
// program, start a shell on a pseudo-terminal, pass its output back.
//
// One message per line, as JSON. Nothing here knows about sockets or
// processes, so the framing and the handshake can be tested on their own.
import crypto from 'crypto';
import { StringDecoder } from 'string_decoder';

/** On the command line of the copy of this app that is the helper. */
export const HELPER_FLAG = '--administrator-helper';
/** Windows: where the helper finds out which socket to connect to. */
export const RENDEZVOUS_FLAG = '--rendezvous=';
/** Bumped when either side stops understanding the other. They ship together. */
export const WIRE_VERSION = 1;

// A line longer than this is not something either side sends: the largest
// real one is a chunk of output, which is far smaller.
const MAX_LINE_CHARS = 4 * 1024 * 1024;

/** Where the helper connects, and what proves each end to the other. */
export interface Rendezvous {
  /** A Unix socket path, or a Windows named pipe. */
  Socket: string;
  /** 32 random bytes, hex. Made for one start of the helper and never reused. */
  Secret: string;
}

export type SpawnKind = 'pipe' | 'pty';

/** Client to helper. */
export type ToHelper =
  | { T: 'challenge'; Nonce: string; Version: number }
  | { T: 'welcome'; Proof: string }
  | {
      T: 'spawn';
      ID: number;
      Kind: SpawnKind;
      /** Null (pty only): the login shell of the account the helper runs as. */
      File: string | null;
      Args: string[];
      /** Pipe only: for spawn's `windowsVerbatimArguments`. */
      Verbatim?: boolean;
      /** Pipe only: it is spoken to on its standard input, and ends when that does. */
      Listens?: boolean;
      /** Null: the home folder of the account the helper runs as. */
      Cwd: string | null;
      Env: Record<string, string>;
      Cols?: number;
      Rows?: number;
    }
  | { T: 'input'; ID: number; Data: string }
  /** Pipe only: nothing more is said to it. */
  | { T: 'end'; ID: number }
  | { T: 'resize'; ID: number; Cols: number; Rows: number }
  | { T: 'pause'; ID: number }
  | { T: 'resume'; ID: number }
  | { T: 'kill'; ID: number; Signal?: string };

/** Helper to client. */
export type FromHelper =
  | {
      T: 'hello';
      Proof: string;
      Nonce: string;
      Version: number;
      /** Whether the helper really has administrator rights. */
      Elevated: boolean;
      Pid: number;
    }
  | { T: 'started'; ID: number; Pid: number | null }
  /** Output. `o`/`e`: stdout/stderr, base64. `t`: a terminal's, as text. */
  | { T: 'data'; ID: number; S: 'o' | 'e' | 't'; D: string }
  /** The process ended. A terminal sends only this. */
  | { T: 'exit'; ID: number; Code: number | null; Signal: string | number | null }
  /** The process ended and nothing holds its output open any more. */
  | { T: 'close'; ID: number; Code: number | null; Signal: string | null }
  /** It never started. */
  | { T: 'error'; ID: number; Message: string };

export function Encode(Message: ToHelper | FromHelper): string {
  return `${JSON.stringify(Message)}\n`;
}

/**
 * Turns the bytes of a connection back into messages. `OnBroken` is called
 * once, for a line that is not a message at all; nothing more is read after it.
 */
export function CreateReader<Message extends { T: string }>(
  OnMessage: (Message: Message) => void,
  OnBroken: (Reason: string) => void
): (Chunk: Buffer) => void {
  const Decoder = new StringDecoder('utf8');
  let Pending = '';
  let Broken = false;

  const Fail = (Reason: string): void => {
    Broken = true;
    Pending = '';
    OnBroken(Reason);
  };

  return (Chunk: Buffer): void => {
    if (Broken) return;
    Pending += Decoder.write(Chunk);
    for (;;) {
      const End = Pending.indexOf('\n');
      if (End === -1) break;
      const Line = Pending.slice(0, End);
      Pending = Pending.slice(End + 1);
      if (Line.length === 0) continue;
      let Parsed: unknown;
      try {
        Parsed = JSON.parse(Line);
      } catch {
        Fail('a line that is not JSON');
        return;
      }
      if (
        !Parsed ||
        typeof Parsed !== 'object' ||
        typeof (Parsed as { T?: unknown }).T !== 'string'
      ) {
        Fail('a line that is not a message');
        return;
      }
      OnMessage(Parsed as Message);
      if (Broken) return;
    }
    if (Pending.length > MAX_LINE_CHARS) Fail('a line with no end');
  };
}

export function NewSecret(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function NewNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * What one end sends to show it holds the secret: a keyed hash of the other
 * end's nonce. The role is part of it, so an answer cannot be played back as
 * the other end's.
 */
export function Prove(Secret: string, Role: 'helper' | 'client', Nonce: string): string {
  return crypto.createHmac('sha256', Secret).update(`${Role}:${Nonce}`).digest('hex');
}

export function ProofIsValid(
  Secret: string,
  Role: 'helper' | 'client',
  Nonce: string,
  Proof: unknown
): boolean {
  // Exactly what Prove makes. Read as hex without this, anything after the
  // digits would simply be dropped and the rest taken as a match.
  if (typeof Proof !== 'string' || !/^[0-9a-f]{64}$/.test(Proof)) return false;
  const Expected = Buffer.from(Prove(Secret, Role, Nonce), 'hex');
  const Given = Buffer.from(Proof, 'hex');
  return Given.length === Expected.length && crypto.timingSafeEqual(Given, Expected);
}

/** True for what a rendezvous must be; anything else is refused unread. */
export function IsRendezvous(Value: unknown): Value is Rendezvous {
  if (!Value || typeof Value !== 'object') return false;
  const Candidate = Value as { Socket?: unknown; Secret?: unknown };
  return (
    typeof Candidate.Socket === 'string' &&
    Candidate.Socket.length > 0 &&
    Candidate.Socket.length < 1024 &&
    typeof Candidate.Secret === 'string' &&
    /^[0-9a-f]{64}$/.test(Candidate.Secret)
  );
}

/** Whether this command line is the helper's. */
export function IsHelperLaunch(Argv: readonly string[]): boolean {
  return Argv.includes(HELPER_FLAG);
}

/** Windows: the file named on the helper's command line, or null. */
export function RendezvousPathFrom(Argv: readonly string[]): string | null {
  for (const Argument of Argv) {
    if (Argument.startsWith(RENDEZVOUS_FLAG)) {
      const Value = Argument.slice(RENDEZVOUS_FLAG.length);
      return Value.length > 0 ? Value : null;
    }
  }
  return null;
}
