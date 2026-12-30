/**
 * Which pictures the Remote Desktop capture page compares with the one before them.
 *
 * Finding out that a picture is the same as the last one takes a copy of it, a few
 * megabytes, and a look at every byte. While a video plays or a page scrolls the
 * answer is always no, so after a while only one picture in LOOK_EVERY is looked at.
 * When everything stops, the last picture is compressed that many times more at the
 * most, which only makes it sharper, and then each picture is compared again.
 *
 * Plain counting, tested without a screen.
 */

/** So many different pictures in a row are taken to be a film. */
export const FILM_AFTER = 10;
export const LOOK_EVERY = 15;

/** Take it to be different, keep it to compare the next one with, or compare it. */
export type Look = 'skip' | 'keep' | 'compare';

export class Comparing {
  private Different = 0;
  private Unseen = 0;

  /** What to do with the next picture. */
  Next(): Look {
    if (this.Different < FILM_AFTER) return 'compare';
    this.Unseen += 1;
    if (this.Unseen < LOOK_EVERY - 1) return 'skip';
    if (this.Unseen === LOOK_EVERY - 1) return 'keep';
    this.Unseen = 0;
    return 'compare';
  }

  /** What comparing one came to. */
  Note(Same: boolean): void {
    this.Different = Same ? 0 : this.Different + 1;
  }
}
