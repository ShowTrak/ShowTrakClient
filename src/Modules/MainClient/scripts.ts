// The scripts as a connection fetches them: how a catalog that arrived is read,
// the resync the script runner can ask for, and the run-on-launch sequence.
import type { ScriptCatalogWireEntry } from '@showtrak/protocol';
import type { ServerTrustState } from '@showtrak/protocol/client';
import type { ShowTrakSocket } from '../../types/socket';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as VariableStore } from '../Variables';
import { Manager as LaunchConfigManager } from '../LaunchConfig';
import { HoldBusy, State, type Connection } from './state';

const Logger = CreateLogger('MainClient');

// The GetScripts acknowledgement, kept defensive whatever its declared type: a
// malformed or absent catalog (no argument at all, or not an array) is an empty
// one, never a crash in the code that walks it.
export function CatalogOrEmpty(Scripts: ScriptCatalogWireEntry[]): ScriptCatalogWireEntry[] {
  return Array.isArray(Scripts) ? Scripts : [];
}

// The same acknowledgement, for a deploy: null when what arrived is not a
// catalog. A deploy removes the scripts a catalog no longer has, and an answer
// that went wrong must not read as "the server has no scripts".
export function CatalogOrNull(Scripts: ScriptCatalogWireEntry[]): ScriptCatalogWireEntry[] | null {
  return Array.isArray(Scripts) ? Scripts : null;
}

// How long the server is given to send its catalog when asked for it again.
const RESYNC_CATALOG_TIMEOUT_MS = 20000;

// How the script runner has the scripts fetched again when a script it
// is about to run as administrator is not what the server has: the
// catalog as it is now, then every file that differs, exactly as Deploy
// Scripts does. Over this connection, so from the pinned server when it
// is encrypted.
export function CreateScriptResync(Ctx: Connection): () => Promise<void> {
  const { Socket: ActiveSocket, IP, Port, Trust, IsCurrent } = Ctx;
  return () =>
    new Promise<void>((Resolve, Reject) => {
      if (!IsCurrent() || !ActiveSocket.connected) {
        Reject(new Error('not connected to the server'));
        return;
      }
      const Release = HoldBusy(120000);
      let Settled = false;
      const Timer = setTimeout(() => {
        if (Settled) return;
        Settled = true;
        Release();
        Reject(new Error('the server did not send its scripts in time'));
      }, RESYNC_CATALOG_TIMEOUT_MS);
      ActiveSocket.emit('GetScripts', async (Scripts) => {
        if (Settled) return;
        Settled = true;
        clearTimeout(Timer);
        try {
          await ScriptManager.DownloadScripts(
            IP,
            Port,
            CatalogOrNull(Scripts),
            ...(Trust ? [{ Trust }] : [])
          );
          Resolve();
        } catch (Err) {
          Reject(Err instanceof Error ? Err : new Error(String(Err)));
        } finally {
          Release();
        }
      });
    });
}

// Tells the server that the run-on-launch script could not be started. Kept until
// there is a connection to say it on: being without one is among the reasons a
// script that runs as administrator is refused.
export function ReportLaunchFailure(): void {
  const Failure = State.unreportedLaunchFailure;
  if (!Failure || !State.Socket || !State.Socket.connected) return;
  State.unreportedLaunchFailure = null;
  State.Socket.emit('LaunchScriptFailed', Failure);
}

const NO_ANSWER = Symbol('no answer');

// Run-on-launch orchestration (client side). Runs at most once per process,
// after the first successful connection. Ensures the script catalog (metadata +
// files on disk) and the auto-start settings are up to date with the server,
// then hands off to the main process to show the countdown and execute. Any
// accidental repeat is a no-op thanks to launchSequenceStarted + the main-side
// LaunchActionsHandled guard.
export async function RunLaunchSequence(
  ActiveSocket: ShowTrakSocket,
  IP: string,
  Port: number,
  Trust: ServerTrustState | null
): Promise<void> {
  // The server does not answer on a connection that dropped, or that it refused
  // (encryption required). Nothing has run by then, so the next connection starts over.
  let Abandon = () => {};
  const Abandoned = new Promise<typeof NO_ANSWER>((resolve) => {
    Abandon = () => {
      Logger.warn('Run-on-launch: no answer from the server; trying again on the next connection');
      Answered();
      State.launchSequenceStarted = false;
      resolve(NO_ANSWER);
    };
  });
  // From here on it runs to its end, whatever becomes of the connection.
  const Answered = () => {
    if (State.abandonLaunchSequence === Abandon) State.abandonLaunchSequence = null;
  };
  State.abandonLaunchSequence = Abandon;
  try {
    // 1. Fetch the auto-start settings fresh from the server (single source of
    // truth - the client keeps no local copy). If nothing is configured, stop
    // here so we don't needlessly re-sync scripts on every launch.
    const LaunchConfig = await Promise.race([
      Abandoned,
      new Promise<unknown>((resolve) => {
        ActiveSocket.emit('GetLaunchConfig', (Result) => resolve(Result));
      }),
    ]);
    if (LaunchConfig === NO_ANSWER) return;
    const Normalized = LaunchConfigManager.Normalize(LaunchConfig);
    if (!Normalized.ScriptID) return;

    // 2. A launch script is configured: ensure the catalog + files are current
    // on disk before we run it.
    const Scripts = await Promise.race([
      Abandoned,
      new Promise<ScriptCatalogWireEntry[] | null>((resolve) => {
        ActiveSocket.emit('GetScripts', (Result) => {
          Answered();
          resolve(CatalogOrNull(Result));
        });
      }),
    ]);
    if (Scripts === NO_ANSWER) return;
    try {
      // The pinned server only on an encrypted connection; a plain one calls
      // this exactly as it always has.
      await ScriptManager.DownloadScripts(IP, Port, Scripts, ...(Trust ? [{ Trust }] : []));
    } catch (Err) {
      // A partial deployment failure shouldn't abort launch; the main-side
      // runnable check will skip the specific script if its file is missing.
      Logger.warn(`Run-on-launch: script sync reported issues: ${(Err as Error).message}`);
    }

    // 3. Refresh show variables BEFORE handing off. The connect handler asks for
    // these too, but that request races this sequence, and losing the race means
    // the auto-start script runs against whatever was cached at the last
    // shutdown. Awaiting here makes the launch script see the same values a
    // server-dispatched run would.
    await new Promise<void>((resolve) => {
      let Settled = false;
      const Finish = () => {
        if (Settled) return;
        Settled = true;
        resolve();
      };
      // A server too old to answer never calls back, so this must not be the
      // thing that stops a show machine from running its launch script. The
      // cached values (or none) are used instead.
      const Timer = setTimeout(() => {
        Logger.warn('Run-on-launch: variable fetch timed out; using cached values');
        Finish();
      }, 5000);
      if (typeof Timer.unref === 'function') Timer.unref();
      ActiveSocket.emit('GetVariables', (Payload) => {
        clearTimeout(Timer);
        // The values are in place at once, and scripts are handed them directly.
        // Writing them to the Windows environment, for other programs, is not
        // waited for: one window that does not answer holds that up for seconds
        // for each variable.
        void VariableStore.Set(Payload);
        Finish();
      });
    });

    // 4. Hand off to the main process: countdown + execution. The config is
    // passed in the event payload - nothing is written to disk.
    Logger.log(
      'Run-on-launch: scripts + variables + settings synced, handing off to launch action'
    );
    BroadcastManager.emit('RunLaunchAction', Normalized);
  } catch (Err) {
    Logger.error('Run-on-launch sequence failed', Err);
  } finally {
    Answered();
  }
}
