/**
 * When the Remote Desktop capture page may look at a still screen less often.
 *
 * On Linux the capture copies the whole screen for every picture, also when it is
 * the same one: that is most of what a session costs while nothing happens. The
 * native program can say when something does (`showtrak-desktop watch`), so once
 * the screen has been still for a moment that is asked for, and the capture slows
 * down to REST_FPS until word comes. The first picture after it takes no longer
 * than usual, because going back to the full rate captures at once.
 *
 * The slow capture stays as a check. A change it finds that nothing was said about
 * (a program that moves the pointer itself, a graphics driver that keeps things to
 * itself) is shown late, by up to a second; when that keeps happening, there is no
 * more resting for the rest of the session. Without the program there never is.
 *
 * Plain bookkeeping over times it is given, tested without a screen.
 */

/** How often the screen is looked at while it rests. */
export const REST_FPS = 1;
/** Still for this long. Starting to rest and stopping again both cost a little. */
export const STILL_MS = 1000;
/** So many changes may go by unannounced. */
const MISSES_ALLOWED = 2;

/** What there is to do: ask to be told, capture at REST_FPS, or as the preset says again. */
export type RestStep = 'watch' | 'rest' | 'wake' | null;

export class Rest {
  private State: 'busy' | 'asked' | 'resting' = 'busy';
  private StillSince = Infinity;
  /** The next picture is the first one since the watching began. */
  private FirstLook = false;
  private Misses = 0;

  /** The capture runs as the preset says, whatever was going on. */
  Reset(Now: number): void {
    this.State = 'busy';
    this.StillSince = Now;
  }

  private Wake(Now: number): RestStep {
    const Resting = this.State === 'resting';
    this.Reset(Now);
    return Resting ? 'wake' : null;
  }

  /** A picture that differs from the one before it. */
  NoteChange(Now: number): RestStep {
    // The first one can be of what happened just before anybody was watching.
    if (this.State === 'resting' && !this.FirstLook) this.Misses += 1;
    return this.Wake(Now);
  }

  /** A picture that does not. */
  NoteSame(Now: number): RestStep {
    this.FirstLook = false;
    if (this.State !== 'busy' || this.Misses > MISSES_ALLOWED) return null;
    if (Now - this.StillSince < STILL_MS) return null;
    this.State = 'asked';
    return 'watch';
  }

  /** From now on the next change is announced. Slowing down captures once more, right away. */
  NoteWatching(): RestStep {
    if (this.State !== 'asked') return null;
    this.State = 'resting';
    this.FirstLook = true;
    return 'rest';
  }

  /** Something changed: a picture of it is still to come. */
  NoteAnnounced(Now: number): RestStep {
    return this.State === 'busy' ? null : this.Wake(Now);
  }
}
