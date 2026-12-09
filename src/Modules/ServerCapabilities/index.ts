import type { ServerCapabilities } from '@showtrak/protocol';
import type { ShowTrakSocket } from '../../types/socket';
import { CreateLogger } from '../Logger';

const Logger = CreateLogger('ServerCapabilities');

/**
 * What the currently connected server has told us it understands.
 *
 * The client and the server are versioned and updated independently - there is
 * no minimum-version gate on either side - so a new client routinely talks to an
 * older server. Incremental telemetry (the `*Delta` events) only exists on newer
 * servers, and an older one silently drops unknown events, which would turn a
 * change that used to be reported in seconds into one reported at the next
 * resync.
 *
 * So deltas are opt-in per connection: the client asks, and only uses them if
 * the server answers. Because an older server has no handler for the probe, its
 * acknowledgement is never invoked at all - the absence of a reply IS the
 * answer, which is why this defaults to false and is never given a timeout-based
 * default of true.
 */
let supportsDeltas = false;
// Whether the server shows a running script's console (ScriptExecutionOutput).
// Same rule as deltas: off until the server says otherwise.
let supportsExecutionOutput = false;

export const Manager = {
  /**
   * Ask the connected server what it supports.
   *
   * `OnAnswer` is called with the reply if one comes, and never for an older
   * server.
   *
   * Resolves as soon as the probe has been sent, not when it is answered: the
   * reply may never come, and nothing should wait on it. Callers carry on with
   * full-list reporting and pick up deltas from whenever the answer lands.
   */
  Probe(Socket: ShowTrakSocket, OnAnswer?: (Capabilities: ServerCapabilities) => void): void {
    supportsDeltas = false;
    supportsExecutionOutput = false;
    try {
      Socket.emit('GetServerCapabilities', (Capabilities) => {
        supportsDeltas = !!(Capabilities && Capabilities.Deltas);
        supportsExecutionOutput = !!(Capabilities && Capabilities.ExecutionOutput);
        // Whoever asked gets the whole answer (the encryption offer rides in
        // it). Guarded: nothing a listener does may undo the flags above.
        if (OnAnswer && Capabilities && typeof Capabilities === 'object') {
          try {
            OnAnswer(Capabilities);
          } catch (error) {
            Logger.warn('Capability listener failed', error);
          }
        }
        Logger.log(
          supportsDeltas
            ? 'Server supports incremental telemetry; enabling deltas'
            : 'Server reported no delta support; staying on full lists'
        );
      });
    } catch (error) {
      Logger.warn('Failed to probe server capabilities; staying on full lists', error);
    }
  },

  /** Reset to the safe default. Called whenever the connection drops. */
  Reset(): void {
    supportsDeltas = false;
    supportsExecutionOutput = false;
  },

  SupportsDeltas(): boolean {
    return supportsDeltas;
  },

  SupportsExecutionOutput(): boolean {
    return supportsExecutionOutput;
  },
};
