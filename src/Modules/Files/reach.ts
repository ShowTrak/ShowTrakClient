// Who does it: this user, or an administrator where this user may not and the
// administrator helper is there to ask.
import { spawn } from 'child_process';
import { Manager as Elevation } from '../Elevation';
import { FindProgram } from '../RemoteDesktop/program';
import { LowerChildPriority } from '../Utils/process-priority';
import { FileAgent, FileRefused, type AgentProcess } from './agent';

function Program(): string {
  const File = FindProgram();
  if (!File) throw new FileRefused('failed', 'This copy of ShowTrak Client cannot do that');
  return File;
}

function StartOwn(): AgentProcess {
  const Child = spawn(Program(), ['files'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  // Copying is never worth a stutter in whatever this machine is playing.
  LowerChildPriority(Child);
  // It may end while something is on its way to it. Its end is said by itself.
  Child.stdin.on('error', () => {});
  return Object.assign(Child, {
    Say: (Text: string) => void Child.stdin.write(Text),
    EndInput: () => void Child.stdin.end(),
  });
}

const StartAdministrator = (): AgentProcess =>
  Elevation.SpawnPipe({ File: Program(), Args: ['files'], Listens: true, Cwd: null, Env: {} });

export let Own = new FileAgent(StartOwn);
export let Administrator = new FileAgent(StartAdministrator);

/** For tests: other programs than the real ones. */
export function UseAgents(Start: () => AgentProcess, StartElevated: () => AgentProcess): void {
  CloseAgents();
  Own = new FileAgent(Start);
  Administrator = new FileAgent(StartElevated);
}

export function CloseAgents(): void {
  Own.Close();
  Administrator.Close();
}

/** Whether there is a helper that may do what this user may not. */
export const HasHelper = (): boolean => Elevation.Mode() === 'helper' && !Elevation.StartFailing();

/** Ask as this user, and as administrator when that is what it takes. */
export async function AskEither<T>(
  Op: string,
  Fields: Record<string, unknown>
): Promise<{ Answer: T; ByHelper: boolean }> {
  try {
    return { Answer: await Own.Ask<T>(Op, Fields).Answer, ByHelper: false };
  } catch (Err) {
    if (!(Err instanceof FileRefused) || Err.Code !== 'denied' || !HasHelper()) throw Err;
    try {
      return { Answer: await Administrator.Ask<T>(Op, Fields).Answer, ByHelper: true };
    } catch (Refused) {
      // One that could not be started changes nothing about the first answer.
      throw Refused instanceof FileRefused && Refused.Code !== 'failed' ? Refused : Err;
    }
  }
}

/**
 * The one to give a job to. Found out before it begins, so that it is not half done by
 * the one and has to be finished by the other.
 */
export async function AgentFor(
  What: 'read' | 'move' | 'delete',
  Paths: string[],
  Folder?: string
): Promise<FileAgent> {
  if (!HasHelper()) return Own;
  const Fields = { paths: Paths, folder: Folder, for: What };
  const { reaches } = await Own.Ask<{ reaches: boolean }>('reach', Fields).Answer;
  return reaches ? Own : Administrator;
}
