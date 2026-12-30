// `showtrak-reader`: the small native program that answers what the Windows
// samplers would otherwise ask PowerShell (native/remote-desktop/src/reader).
//
// Two resident powershell.exe hosts are some 150 MB on every client; this is a few,
// and answers its first question at once instead of after a second or two. What it
// says is to the letter what the scripts print, so the samplers read both alike.
//
// It is never needed. Where it is missing, blocked by a virus scanner or keeps
// ending, PowerShell answers as it did before there was a reader. Started with the
// first question and ended when nobody has asked anything for a while.
import { spawn } from 'child_process';

import { CreateLogger } from '../Logger';
import type { Result } from '../../types/client';
import { FileAgent, type AgentProcess, type FileRefused } from '../Files/agent';
import { FindReader } from '../RemoteDesktop/program';
import { ErrorText } from '../AudioMonitor/shared';
import { LowerChildPriority } from '../Utils/process-priority';
import { SCRIPT_TIMED_OUT } from './host';

const Logger = CreateLogger('Reader');

/** A question: what is asked, and whatever belongs to it. */
export interface ReaderQuestion {
  Op: string;
  Fields?: Record<string, unknown>;
}

/** How long PowerShell is asked instead, once the reader has turned out not to work. */
const REST_MS = 10 * 60 * 1000;
/** It ended, or was silent, this often: it does not work here. */
const FAILURES = 3;
/** Ending now and then is not a reason to give up on it. */
const FAILURES_WITHIN_MS = 60 * 1000;

function Start(): AgentProcess {
  const Program = FindReader();
  if (!Program) throw new Error('This copy of ShowTrak Client does not have it');
  const Child = spawn(Program, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  LowerChildPriority(Child);
  // It may end while something is on its way to it. Its end is said by itself.
  Child.stdin.on('error', () => {});
  return Object.assign(Child, {
    Say: (Text: string) => void Child.stdin.write(Text),
    EndInput: () => void Child.stdin.end(),
  });
}

export class Reader {
  readonly #Agent: FileAgent;
  readonly #IsThere: () => boolean;
  #Ended: number[] = [];
  /** Questions in a row that nothing came back for, whatever they were. */
  #Silent = 0;
  #RestsUntil = 0;
  /** By question, for those it could not answer: until when, and who is asked then. */
  readonly #Refused = new Map<string, { Until: number; PowerShellKnows: boolean }>();

  constructor(StartIt: () => AgentProcess, IsThere: () => boolean) {
    this.#Agent = new FileAgent(StartIt);
    this.#IsThere = IsThere;
  }

  /**
   * The answer, or an error that PowerShell would run into as well. `Otherwise` asks
   * PowerShell, and is used when the reader is no help.
   */
  async Ask(
    Question: ReaderQuestion,
    TimeoutMs: number,
    Otherwise: () => Promise<Result<string>>
  ): Promise<Result<string>> {
    const { Op } = Question;
    const Now = Date.now();
    if (Now < this.#RestsUntil || (!this.#Agent.IsRunning && !this.#IsThere())) return Otherwise();
    const Before = this.#Refused.get(Op);
    const Known = Before && Now < Before.Until ? Before : null;
    if (Known?.PowerShellKnows) return Otherwise();

    let Timer: NodeJS.Timeout | undefined;
    const Late = new Promise<null>((Resolve) => {
      Timer = setTimeout(() => Resolve(null), TimeoutMs);
      Timer.unref();
    });
    try {
      const { Answer } = this.#Agent.Ask<string>(Op, Question.Fields ?? {});
      const Said = await Promise.race([Answer, Late]);
      if (Said === null) {
        // As slow in PowerShell, and an application that is slow to open would be
        // opened twice: not asked again there.
        this.#NoteSilence();
        const Slow = new Error(`Windows did not answer within ${TimeoutMs / 1000} seconds`);
        return [Object.assign(Slow, { code: SCRIPT_TIMED_OUT }), null];
      }
      this.#Silent = 0;
      this.#Refused.delete(Op);
      return [null, Said];
    } catch (Err) {
      if (String((Err as FileRefused).Code) !== 'refused') {
        this.#NoteEnd(Err);
        return Otherwise();
      }
      this.#Silent = 0;
      if (Known) return [Err, null];
      const Outcome = await Otherwise();
      const PowerShellKnows = !Outcome[0];
      this.#Refused.set(Op, { Until: Date.now() + REST_MS, PowerShellKnows });
      Logger.debug(`It could not answer "${Op}": ${ErrorText(Err, 'no reason given')}`);
      return Outcome;
    } finally {
      clearTimeout(Timer);
    }
  }

  Close(): void {
    this.#Agent.Close();
  }

  #NoteEnd(Err: unknown): void {
    const Now = Date.now();
    // One end fails everything that was asked of it at the time.
    if (this.#Ended.at(-1) === Now) return;
    this.#Ended = this.#Ended.filter((At) => Now - At < FAILURES_WITHIN_MS);
    this.#Ended.push(Now);
    if (this.#Ended.length >= FAILURES) this.#Rest(ErrorText(Err, 'it ended'));
  }

  #NoteSilence(): void {
    this.#Silent += 1;
    if (this.#Silent >= FAILURES) this.#Rest('it does not answer');
  }

  #Rest(Why: string): void {
    this.#Ended = [];
    this.#Silent = 0;
    this.#RestsUntil = Date.now() + REST_MS;
    this.#Agent.Close();
    Logger.warn(`The reader does not work here (${Why}). PowerShell is used for 10 minutes.`);
  }
}

/** `SHOWTRAK_READER=0` leaves everything to PowerShell. */
const IsThere = (): boolean => process.env.SHOWTRAK_READER !== '0' && FindReader() !== null;

export const Native = new Reader(Start, IsThere);
