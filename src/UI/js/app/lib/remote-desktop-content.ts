/**
 * What the Remote Desktop capture page tells OpenH264 it is looking at.
 *
 * Told that it is text, it looks for what has moved on the screen: a page that
 * scrolls stays sharp and takes a quarter of the bandwidth. For a film that search
 * finds nothing and is most of the work, three times what compressing it as a film
 * takes. So it is text, until picture after picture needs everything the bandwidth
 * has for one, and again once the screen is still.
 *
 * Each change costs a picture that decoding can start from. On a link that is slow
 * enough for that to matter (the lighter presets) it always stays text.
 *
 * Plain counting, tested without a screen.
 */

/** As WebCodecs has it: `VideoEncoderConfig.contentHint`. */
export type ContentHint = 'text' | 'motion';

/** From the presets with this bandwidth up. */
export const FILM_FROM_BPS = 3_000_000;
/** A picture that takes this much of its share of the bandwidth could be of a film. */
const HEAVY = 0.7;
/** So many of them, and one that is light takes away this many. */
export const FILM_AFTER = 30;
const LIGHT = 2;
/** Still for this long, it is over. */
export const STILL_MS = 1000;

export class Content {
  Hint: ContentHint = 'text';
  private ShareBytes = Infinity;
  private Heavy = 0;
  private StillSince: number | null = null;

  /** Other settings: text again, and whether that may change under them. */
  Configure(Bitrate: number, Fps: number): void {
    this.ShareBytes = Bitrate >= FILM_FROM_BPS ? Bitrate / Fps / 8 : Infinity;
    if (this.ShareBytes === Infinity) this.Hint = 'text';
    this.Heavy = 0;
  }

  /** A picture was compressed. True when the hint is another one from now on. */
  NoteOutput(Bytes: number, Key: boolean): boolean {
    // One that decoding starts from is large whatever it is of.
    if (Key || this.Hint === 'motion') return false;
    const Step = Bytes >= this.ShareBytes * HEAVY ? 1 : -LIGHT;
    this.Heavy = Math.max(0, this.Heavy + Step);
    return this.Heavy >= FILM_AFTER && this.Use('motion');
  }

  /** A picture that differs from the one before it. */
  NoteChange(): void {
    this.StillSince = null;
  }

  /** And one that does not. True when the hint is another one from now on. */
  NoteSame(Now: number): boolean {
    this.StillSince ??= Now;
    return this.Hint === 'motion' && Now - this.StillSince >= STILL_MS && this.Use('text');
  }

  private Use(Hint: ContentHint): true {
    this.Hint = Hint;
    this.Heavy = 0;
    return true;
  }
}
