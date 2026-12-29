// Closing, ending and opening an application on macOS.
import { existsSync } from 'node:fs';

import {
  IsShowTrakServer,
  NOT_INSTALLED,
  STOPS_SHOWTRAK,
  type ApplicationControls,
  type Asked,
  type Opened,
} from './control';
import { Recall } from './known';
import { execFileAsync, MacInstances } from './samplers';

// Finder, the Dock, the menu bar: macOS starts them again, or signs out.
const PART_OF_MACOS = /^\/System\/Library\/CoreServices\/[^/]+\.app\/?$/;

/** What its own Quit does, without the permission an Apple event of ours would need. */
const QUIT = `ObjC.import('AppKit');
function run(Pids) {
  const Refused = Pids.filter((Pid) => {
    const App = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(Pid));
    return !App.isNil() && !App.terminate;
  });
  return 'refused ' + Refused.length;
}`;

async function ProcessesOf(Name: string): Promise<number[]> {
  const Answers = await Promise.all(
    MacInstances(Name).map((Asn) => execFileAsync('lsappinfo', ['info', '-only', 'pid', Asn]))
  );
  return Answers.map(([, Output]) => Number(/"?pid"?\s*=\s*(\d+)/i.exec(Output)?.[1])).filter(
    (Pid) => Pid > 0
  );
}

const NOT_FOUND: Asked = { Failure: 'macOS did not say which process it is', Pids: [] };

export const Controls: ApplicationControls = {
  WhyNotStopped(Name) {
    if (IsShowTrakServer(Name)) return STOPS_SHOWTRAK;
    return PART_OF_MACOS.test(Recall(Name)?.Path ?? '')
      ? `${Name} is part of macOS and always runs`
      : null;
  },

  WhyNotOpened: ({ Path }) => (existsSync(Path) ? null : NOT_INSTALLED),

  async Close(Name): Promise<Asked> {
    const Pids = await ProcessesOf(Name);
    if (!Pids.length) return NOT_FOUND;
    const [Err, Output] = await execFileAsync('osascript', [
      '-l',
      'JavaScript',
      '-e',
      QUIT,
      ...Pids.map(String),
    ]);
    const Refused = Err || !/refused 0/.test(Output);
    return { Failure: Refused ? 'macOS could not ask it to quit' : null, Pids: [] };
  },

  async End(Name): Promise<Asked> {
    const Pids = await ProcessesOf(Name);
    if (!Pids.length) return NOT_FOUND;
    for (const Pid of Pids) {
      try {
        process.kill(Pid, 'SIGKILL');
      } catch (Err) {
        if ((Err as NodeJS.ErrnoException).code !== 'ESRCH') {
          return { Failure: 'macOS refused access', Pids: [] };
        }
      }
    }
    return { Failure: null, Pids: [] };
  },

  async Open({ Path }): Promise<Opened> {
    const [Err] = await execFileAsync('open', [Path]);
    return { Failure: Err ? 'macOS could not open it' : null, Pid: null };
  },
};
