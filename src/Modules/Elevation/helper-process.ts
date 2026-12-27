// The administrator helper's own run: find out where the client is listening,
// connect, prove to each other who is who, and then do what it asks until it
// goes away.
//
// Runs in the copy of this app that the system started with administrator
// rights (src/helper-main.ts). The work itself is ./helper-core; this is the
// connection around it, and when the helper stops:
//   - at once, when it cannot reach the client or either proof is wrong;
//   - once the client has gone AND nothing it started still holds output open
//     (which is also how the client lets go of a helper it has no more use
//     for);
//   - after a while with nothing to do, connected or not: an idle program
//     with administrator rights is not left running.
import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';

import { ProbeMachine } from '../Terminal/machine';
import { LoginArgsFor } from '../Terminal/shells';
import { CreateHelper, type HelperDependencies, type HelperIdentity } from './helper-core';
import {
  CreateReader,
  Encode,
  IsRendezvous,
  NewNonce,
  ProofIsValid,
  Prove,
  RendezvousPathFrom,
  WIRE_VERSION,
  type FromHelper,
  type Rendezvous,
  type ToHelper,
} from './wire';

/**
 * How long the helper stays with nothing running before it stops by itself.
 * The client lets an idle helper go sooner than this (see the broker's
 * IDLE_CLOSE_MS), so that the two never cross: this is for a client that has
 * stopped paying attention.
 */
export const IDLE_EXIT_MS = 5 * 60 * 1000;
const RENDEZVOUS_TIMEOUT_MS = 10 * 1000;
const HANDSHAKE_TIMEOUT_MS = 10 * 1000;
const IDLE_CHECK_MS = 2000;

export interface HelperRunOptions {
  Argv: readonly string[];
  Platform: NodeJS.Platform;
  Env: NodeJS.ProcessEnv;
  Stdin: NodeJS.ReadableStream;
  Identity: HelperIdentity;
  SpawnPty: HelperDependencies['SpawnPty'];
  Log(Message: string): void;
  /** For tests: stop sooner, connect elsewhere, or answer the question itself. */
  IdleExitMs?: number;
  IsElevated?: () => Promise<boolean>;
}

/** One line from standard input: how the client says where it is (macOS, Linux). */
function ReadLine(Stream: NodeJS.ReadableStream, TimeoutMs: number): Promise<string> {
  return new Promise((Resolve, Reject) => {
    let Text = '';
    const Timer = setTimeout(
      () => Finish(new Error('nothing arrived on standard input')),
      TimeoutMs
    );
    const OnData = (Chunk: Buffer | string): void => {
      Text += Chunk.toString();
      const End = Text.indexOf('\n');
      if (End !== -1) Finish(null, Text.slice(0, End));
    };
    const OnEnd = (): void =>
      Finish(Text.length > 0 ? null : new Error('standard input closed'), Text);
    const Finish = (Err: Error | null, Line = ''): void => {
      clearTimeout(Timer);
      Stream.removeListener('data', OnData);
      Stream.removeListener('end', OnEnd);
      if (Err) Reject(Err);
      else Resolve(Line);
    };
    Stream.on('data', OnData);
    Stream.on('end', OnEnd);
  });
}

export async function ReadRendezvous(Options: {
  Argv: readonly string[];
  Platform: NodeJS.Platform;
  Stdin: NodeJS.ReadableStream;
}): Promise<Rendezvous> {
  let Text: string;
  if (Options.Platform === 'win32') {
    // A scheduled task takes no input: the client leaves a note where the
    // task's command line says to look.
    const File = RendezvousPathFrom(Options.Argv);
    if (!File) throw new Error('the command line names no rendezvous file');
    Text = fs.readFileSync(File, 'utf8');
  } else {
    Text = await ReadLine(Options.Stdin, RENDEZVOUS_TIMEOUT_MS);
  }
  const Parsed: unknown = JSON.parse(Text);
  if (!IsRendezvous(Parsed)) throw new Error('the rendezvous is not one');
  return Parsed;
}

async function DefaultIsElevated(
  Platform: NodeJS.Platform,
  Env: NodeJS.ProcessEnv
): Promise<boolean> {
  if (Platform !== 'win32') {
    return typeof process.getuid === 'function' && process.getuid() === 0;
  }
  return (await ProbeMachine(Platform, Env)).Elevated;
}

/**
 * Run the helper. Resolves with the exit code once it is over; never rejects.
 */
export async function RunHelper(Options: HelperRunOptions): Promise<number> {
  const { Log } = Options;
  let Meeting: Rendezvous;
  try {
    Meeting = await ReadRendezvous(Options);
  } catch (Err) {
    Log(`No rendezvous: ${Err instanceof Error ? Err.message : String(Err)}`);
    return 2;
  }
  const Elevated = await (
    Options.IsElevated ? Options.IsElevated() : DefaultIsElevated(Options.Platform, Options.Env)
  ).catch(() => false);

  return new Promise<number>((Resolve) => {
    const Socket = net.connect(Meeting.Socket);
    const MyNonce = NewNonce();
    let Stage: 'challenge' | 'welcome' | 'ready' | 'over' = 'challenge';
    let IdleSince = Date.now();
    let Connected = false;

    // False once what has been written is waiting for the client to read it.
    const Send = (Message: FromHelper): boolean =>
      Socket.writable ? Socket.write(Encode(Message)) : true;

    const Helper = CreateHelper({
      Platform: Options.Platform,
      Env: Options.Env,
      Identity: Options.Identity,
      Spawn: (File, Args, SpawnOptions) => spawn(File, Args, SpawnOptions),
      SpawnPty: Options.SpawnPty,
      LoginArgs: LoginArgsFor,
      Send,
      Log,
    });

    const Finish = (Code: number, Why: string): void => {
      if (Stage === 'over') return;
      Stage = 'over';
      clearTimeout(HandshakeTimer);
      clearInterval(IdleTimer);
      Log(`Stopping: ${Why}`);
      Socket.destroy();
      Resolve(Code);
    };

    const HandshakeTimer = setTimeout(
      () => Finish(2, 'the client did not finish introducing itself'),
      HANDSHAKE_TIMEOUT_MS
    );

    const IdleExitMs = Options.IdleExitMs ?? IDLE_EXIT_MS;
    const IdleTimer = setInterval(
      () => {
        if (Stage !== 'ready') return;
        if (!Helper.IsIdle()) {
          IdleSince = Date.now();
          return;
        }
        if (!Connected) Finish(0, 'the client has gone and nothing is left running');
        // What a program printed before it ended may still be on its way to
        // the client: stopping now would throw the end of it away.
        else if (Socket.writableLength > 0) IdleSince = Date.now();
        else if (Date.now() - IdleSince >= IdleExitMs) Finish(0, 'nothing to do');
      },
      Math.min(IDLE_CHECK_MS, IdleExitMs)
    );

    const OnMessage = (Message: ToHelper): void => {
      if (Stage === 'challenge') {
        if (Message.T !== 'challenge' || typeof Message.Nonce !== 'string') {
          Finish(2, 'the client did not start with a challenge');
          return;
        }
        Stage = 'welcome';
        Send({
          T: 'hello',
          Proof: Prove(Meeting.Secret, 'helper', Message.Nonce),
          Nonce: MyNonce,
          Version: WIRE_VERSION,
          Elevated,
          Pid: process.pid,
        });
        return;
      }
      if (Stage === 'welcome') {
        if (
          Message.T !== 'welcome' ||
          !ProofIsValid(Meeting.Secret, 'client', MyNonce, Message.Proof)
        ) {
          Finish(2, 'what connected is not the client that started this helper');
          return;
        }
        clearTimeout(HandshakeTimer);
        Stage = 'ready';
        IdleSince = Date.now();
        Log(`Connected to the client${Elevated ? '' : ' (without administrator rights)'}`);
        return;
      }
      if (Stage === 'ready') {
        IdleSince = Date.now();
        Helper.Handle(Message);
      }
    };

    const Read = CreateReader<ToHelper>(OnMessage, (Reason) =>
      Finish(2, `the client sent ${Reason}`)
    );

    Socket.on('connect', () => {
      Connected = true;
    });
    Socket.on('data', Read);
    Socket.on('drain', () => Helper.Drained());
    Socket.on('error', (Err) => {
      if (!Connected) Finish(2, `could not reach the client: ${Err.message}`);
    });
    Socket.on('close', () => {
      if (Stage !== 'ready') {
        Finish(2, 'the connection closed before it was set up');
        return;
      }
      Connected = false;
      Helper.Disconnect();
      // Something it started may still be ending: the idle check then ends the
      // helper once nothing of it is left.
      if (Helper.IsIdle()) Finish(0, 'the client has gone and nothing is left running');
    });
  });
}
