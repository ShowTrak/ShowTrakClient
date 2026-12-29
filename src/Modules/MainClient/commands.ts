// What the server can ask of this machine over the connection: update itself,
// delete, deploy and run scripts, forget its adoption, take new variables, show
// who it is, change an audio level and start or stop a service or an application.
// Each answers on the socket the request arrived on.
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as VariableStore } from '../Variables';
import { Manager as AudioMonitor } from '../AudioMonitor';
import { Manager as ProcessMonitor } from '../ProcessMonitor';
import { Manager as ServiceMonitor } from '../ServiceMonitor';
import { HandleIdentifyRequests } from '../IdentifyOverlay/requests';
import { CreateOutputStreamer } from '../ScriptManager/output-stream';
import { Manager as ServerCapabilities } from '../ServerCapabilities';
import { ErrorMessage, ReadIdentityToken } from '../Utils';
import { CatalogOrNull } from './scripts';
import { HoldBusy, type Connection } from './state';

const Logger = CreateLogger('MainClient');

/** Register every command the server sends, in the order they always were. */
export function RegisterServerCommands(Ctx: Connection): void {
  RegisterSoftwareUpdates(Ctx);
  RegisterScriptDeployment(Ctx);
  RegisterAdoptionAndVariables(Ctx);
  RegisterScriptExecution(Ctx);

  // Identify mode: show a full-screen overlay so an operator can locate this
  // machine. The overlay windows live in the main process (IdentifyOverlay).
  HandleIdentifyRequests(Ctx.Socket);

  RegisterAudioControl(Ctx);
  RegisterServiceControl(Ctx);
  RegisterApplicationControl(Ctx);
}

function RegisterSoftwareUpdates({ Socket: ActiveSocket, IP, Port }: Connection): void {
  ActiveSocket.on('UpdateSoftware', async (RequestID) => {
    Logger.log('Received UpdateSoftware request');
    BroadcastManager.emit('UpdateSoftware', async (Err) => {
      Logger.log(`UpdateSoftware callback executed for RequestID: ${RequestID}`);
      ActiveSocket.emit('ScriptExecutionResponse', RequestID, Err);
    });
  });

  ActiveSocket.on('UpdateSoftwareFromLAN', async (RequestID, Payload = {}) => {
    Logger.log('Received UpdateSoftwareFromLAN request');
    BroadcastManager.emit(
      'UpdateSoftwareFromLAN',
      {
        FeedURL: `http://${IP}:${Port}${Payload && Payload.FeedPath ? Payload.FeedPath : '/updates/client/latest/'}`,
        ReleaseVersion: Payload && Payload.ReleaseVersion ? Payload.ReleaseVersion : null,
      },
      (Progress = 0, StatusText = '') => {
        if (!ActiveSocket.connected) return;
        ActiveSocket.emit('ScriptExecutionProgress', RequestID, Progress, StatusText);
      },
      async (Err) => {
        Logger.log(`UpdateSoftwareFromLAN callback executed for RequestID: ${RequestID}`);
        if (!ActiveSocket.connected) return;
        ActiveSocket.emit('ScriptExecutionResponse', RequestID, Err || null);
      }
    );
  });
}

function RegisterScriptDeployment({ Socket: ActiveSocket, IP, Port, Trust }: Connection): void {
  ActiveSocket.on('DeleteScripts', async (RequestID) => {
    const Release = HoldBusy();
    try {
      await ScriptManager.DeleteScripts();
      // The server only sends this when tearing the client's deployment down, so
      // the show's variables go too - otherwise an unadopted machine keeps them
      // in its Windows environment forever.
      await VariableStore.Clear();
      ActiveSocket.emit('ScriptExecutionResponse', RequestID, null);
    } catch (Err) {
      Logger.error('Failed to delete scripts', Err);
      if (ActiveSocket.connected) {
        ActiveSocket.emit(
          'ScriptExecutionResponse',
          RequestID,
          Err instanceof Error ? Err.message : String(Err)
        );
      }
    } finally {
      Release();
    }
  });

  ActiveSocket.on('UpdateScripts', async (RequestID) => {
    // Capped: the catalog is waited for, and would never come if this
    // connection dropped first.
    const Release = HoldBusy(120000);
    try {
      ActiveSocket.emit('GetScripts', async (Scripts) => {
        try {
          await ScriptManager.DownloadScripts(
            IP,
            Port,
            CatalogOrNull(Scripts),
            ...(Trust ? [{ Trust }] : [])
          );
          ActiveSocket.emit('ScriptExecutionResponse', RequestID, null);
        } catch (Err) {
          const Message =
            Err && (Err as Error).message
              ? (Err as Error).message
              : String(Err || 'Failed to deploy scripts');
          Logger.error('UpdateScripts failed during download', Message);
          ActiveSocket.emit('ScriptExecutionResponse', RequestID, Message);
        } finally {
          Release();
        }
      });
    } catch (Err) {
      Release();
      const Message =
        Err && (Err as Error).message
          ? (Err as Error).message
          : String(Err || 'Failed to deploy scripts');
      Logger.error('UpdateScripts failed before download', Message);
      ActiveSocket.emit('ScriptExecutionResponse', RequestID, Message);
    }
  });
}

function RegisterAdoptionAndVariables({ Socket: ActiveSocket, IP, Port }: Connection): void {
  ActiveSocket.on('Unadopt', async (Info) => {
    BroadcastManager.emit('ServerAdoptionRejected', {
      IP,
      Port,
      Reason: Info && Info.Reason ? String(Info.Reason) : null,
      ServerIdentity: ReadIdentityToken(Info) || null,
    });
  });

  // Pushed whenever a variable definition or this client's overrides change.
  ActiveSocket.on('SetVariables', async (Payload) => {
    await VariableStore.Set(Payload);
  });
}

function RegisterScriptExecution({ Socket: ActiveSocket, Secure }: Connection): void {
  ActiveSocket.on('ExecuteScript', async (RequestID, ScriptID, Variables, Options) => {
    // A server that knows about running as administrator says which it wants
    // with every run. An older one says nothing, and the script's own
    // setting in the catalog decides.
    const Elevated =
      Options && typeof Options === 'object' && typeof Options.Elevated === 'boolean'
        ? Options.Elevated
        : null;
    Logger.log(
      `Received ExecuteScript for RequestID: ${RequestID}, ScriptID: ${ScriptID}` +
        (Elevated ? ' (as administrator)' : '')
    );
    // Relay per-stage progress back to the server so the operator's execution
    // panel can fill a progress bar / show a running spinner for this client.
    const ReportProgress = (Progress = 0, StatusText = '') => {
      if (!ActiveSocket.connected) return;
      ActiveSocket.emit('ScriptExecutionProgress', RequestID, Progress, StatusText);
    };
    // Stream the console only to a server that shows it (older servers
    // would drop the event). Flushed before the result so the server's
    // console is complete when it records the outcome.
    const Output = ServerCapabilities.SupportsExecutionOutput()
      ? CreateOutputStreamer((Chunks, Truncated) => {
          if (!ActiveSocket.connected) return;
          ActiveSocket.emit('ScriptExecutionOutput', RequestID, Chunks, Truncated);
        })
      : null;
    const Release = HoldBusy();
    let Err: Awaited<ReturnType<typeof ScriptManager.Execute>>[0];
    let Success: Awaited<ReturnType<typeof ScriptManager.Execute>>[1];
    try {
      [Err, Success] = await ScriptManager.Execute(
        RequestID,
        ScriptID,
        ReportProgress,
        VariableStore.Adopt(Variables),
        Output ? (Stream, Text) => Output.Write(Stream, Text) : null,
        { Elevated, Encrypted: Secure }
      );
    } finally {
      // Released before the result goes out: by then nothing else is owed.
      Release();
    }
    if (Output) Output.Close();
    if (Err) {
      Logger.error(`Error executing script: ${Err}`);
      ActiveSocket.emit('ScriptExecutionResponse', RequestID, Err, null);
    } else {
      Logger.success(`Script executed successfully: ${RequestID} ${ScriptID}`);
      ActiveSocket.emit('ScriptExecutionResponse', RequestID, null, Success);
    }
  });
}

function RegisterAudioControl({ Socket: ActiveSocket }: Connection): void {
  // Remote level/mute control from the server. The ack is the server's only
  // answer, so it is sent on every path - including a malformed request.
  ActiveSocket.on('SetAudioLevel', async (Request, Callback) => {
    let Result: { Success: boolean; Error: string | null };
    try {
      Result = await AudioMonitor.SetLevel(Request);
    } catch (Err) {
      Result = { Success: false, Error: ErrorMessage(Err, 'Audio level change failed') };
    }
    if (typeof Callback === 'function') Callback(Result);
  });
}

/** Do what the server asked, holding off an update of this app. Never rejects. */
async function Carry<T extends { Success: boolean; Error: string | null }>(
  Work: () => Promise<T>,
  Fallback: string
): Promise<T | { Success: false; Error: string }> {
  const Release = HoldBusy();
  try {
    return await Work();
  } catch (Err) {
    return { Success: false, Error: ErrorMessage(Err, Fallback) };
  } finally {
    Release();
  }
}

// Both answered on every path, like an audio level.

function RegisterServiceControl({ Socket: ActiveSocket, Secure }: Connection): void {
  ActiveSocket.on('ControlService', async (Request, Callback) => {
    const Result = await Carry(
      () => ServiceMonitor.Control(Request, Secure),
      'The service could not be changed'
    );
    if (typeof Callback === 'function') Callback(Result);
  });
}

function RegisterApplicationControl({ Socket: ActiveSocket, Secure }: Connection): void {
  ActiveSocket.on('ControlApplication', async (Request, Callback) => {
    const Result = await Carry(
      () => ProcessMonitor.Control(Request, Secure),
      'The application could not be changed'
    );
    if (typeof Callback === 'function') Callback(Result);
  });
}
