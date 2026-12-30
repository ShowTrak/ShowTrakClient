/**
 * When the Remote Desktop capture page may compress a picture, and when it
 * sends the same one again.
 *
 * Every frame that is compressed is sent, so holding back happens before that:
 * while the operator's window has too many frames still to draw, or this
 * machine has more than one still to send, nothing is compressed, and the newest
 * picture goes once there is room. Old pictures are never queued, and nothing
 * ever has to be repaired with a full frame.
 *
 * Too many is counted in frames, and in bytes as well: a dozen frames of a video
 * are a picture that is ten seconds late on a slow link. How much a link carries is
 * learned from how long its frames took to be acknowledged, and only what fits in
 * a moment of that is ever on the way. One frame always may be, whatever its size.
 *
 * It also keeps to the preset's bandwidth. The compressor does its best, but one
 * that is given noise, or a new picture every frame, goes over it many times;
 * then there are fewer pictures instead.
 *
 * Plain bookkeeping over numbers and times it is given, tested without a screen.
 */

/**
 * When a picture that has stopped changing is sent again: this long after the
 * next one would have come.
 */
export const SETTLE_AT_MS = [100, 300, 600, 950];

/**
 * How far ahead of its bandwidth a session may get, in time. A new picture of
 * the whole screen costs about this much, and must not wait.
 */
const AHEAD_MS = 1000;

/** How much of what the link carries may be on the way, on top of the way itself. */
const ON_THE_WAY_MS = 400;
/** And always this much: frames this small say little about a link. */
const ON_THE_WAY_MIN_BYTES = 16 * 1024;
/** The best of so many acknowledgements stands for the link. */
const RATE_SAMPLES = 8;

interface FrameOnTheWay {
  Seq: number;
  Bytes: number;
  At: number;
}

export class Pacer {
  private MaxUnacknowledged = 3;
  private IntervalMs = 0;
  private MinIntervalMs = 0;
  /** At least this long between two pictures, whatever the preset says (Limit). */
  private LimitMs = 0;
  private Bitrate = Infinity;
  /** When what has been sent would have gone out at the preset's bandwidth. */
  private PaidUntil = 0;
  /** Handed to the encoder and not out yet, by the time they were captured. */
  private InEncoder: { Timestamp: number; Key: boolean }[] = [];
  /** Compressed and not acknowledged, oldest first. */
  private OnTheWay: FrameOnTheWay[] = [];
  private LastBytes = 0;
  private AcknowledgedAt = -Infinity;
  /** Bytes a millisecond, by the last few acknowledgements. */
  private Rates: number[] = [];
  /** The quickest any frame was sent and acknowledged. */
  private Quickest = { TookMs: Infinity, Bytes: 0 };
  private Sent = 0;
  private Acknowledged = 0;
  private Written = 0;
  private LastAt = -Infinity;
  private Changed = false;
  private WantsKey = true;
  private ChangedAt = 0;
  /** How many of SETTLE_AT_MS have been sent for this picture. */
  private Settled = SETTLE_AT_MS.length;

  Configure(MaxUnacknowledged: number, Fps: number, Bitrate: number): void {
    this.MaxUnacknowledged = MaxUnacknowledged;
    this.IntervalMs = 1000 / Fps;
    this.Bitrate = Bitrate;
    this.PaidUntil = 0;
    // The capture already runs at the preset's rate; this only stops a burst when
    // it does not. Exactly the interval would drop every other frame to jitter.
    this.MinIntervalMs = 700 / Fps;
    this.WantsKey = true;
    // Whatever the old encoder still held is not coming any more.
    this.InEncoder = [];
  }

  /**
   * No more pictures a second than this for now, or as many as the preset has again
   * (null). What was held back then goes at once, and settles as after a change.
   */
  Limit(Fps: number | null, Now: number): void {
    const Before = this.LimitMs;
    this.LimitMs = Fps === null ? 0 : 1000 / Fps;
    if (this.LimitMs >= Before) return;
    this.ChangedAt = Now;
    this.Settled = 0;
  }

  /** When the next picture may go at the earliest. */
  private NotBefore(): number {
    return this.LastAt + Math.max(this.MinIntervalMs, this.LimitMs);
  }

  /** The next frame is to be one that decoding can start from. */
  WantKey(): void {
    this.WantsKey = true;
  }

  /** The screen changed. Answers whether the change before it was never sent. */
  NoteChange(Now: number): boolean {
    // One that waits for its turn at a lower rate is not missed: that is the rate.
    const Missed = this.Changed && (!this.LimitMs || !this.HasRoom());
    this.Changed = true;
    this.ChangedAt = Now;
    this.Settled = 0;
    return Missed;
  }

  NoteProgress(Acknowledged: number, Written: number, Now: number): void {
    this.Written = Math.max(this.Written, Written);
    if (Acknowledged <= this.Acknowledged) return;
    this.Acknowledged = Acknowledged;
    const Through = this.OnTheWay.filter((Frame) => Frame.Seq <= Acknowledged);
    const [First] = Through;
    if (!First) return;
    this.OnTheWay = this.OnTheWay.filter((Frame) => Frame.Seq > Acknowledged);
    // One that was sent while others were on the way came right behind them.
    const BusyMs = Math.max(1, Now - Math.max(First.At, this.AcknowledgedAt));
    const Bytes = Through.reduce((Sum, Frame) => Sum + Frame.Bytes, 0);
    this.Rates = [...this.Rates, Bytes / BusyMs].slice(-RATE_SAMPLES);
    const TookMs = Now - First.At;
    if (TookMs < this.Quickest.TookMs) this.Quickest = { TookMs, Bytes };
    this.AcknowledgedAt = Now;
  }

  /** How many bytes may be on the way at once. */
  private RoomBytes(): number {
    if (!this.Rates.length) return ON_THE_WAY_MIN_BYTES;
    const Rate = Math.max(...this.Rates);
    // The way itself is what is left of a trip without the time its bytes needed.
    const WayMs = Math.max(0, this.Quickest.TookMs - this.Quickest.Bytes / Rate);
    return Math.max(ON_THE_WAY_MIN_BYTES, Rate * (ON_THE_WAY_MS + WayMs));
  }

  /** Whether another frame may be compressed. */
  HasRoom(): boolean {
    const Frames = this.InEncoder.length + this.Sent - this.Acknowledged;
    if (!Frames) return true;
    const Unsent = this.Sent - this.Written;
    if (Frames >= this.MaxUnacknowledged || Unsent > 1 || this.InEncoder.length >= 2) return false;
    // What is still being compressed is taken to be as large as the last one.
    const Bytes = this.OnTheWay.reduce((Sum, Frame) => Sum + Frame.Bytes, 0);
    return Bytes + this.InEncoder.length * this.LastBytes < this.RoomBytes();
  }

  /** When the picture as it is now is next due to be sent again, or null. */
  private SettleAt(): number | null {
    const After = SETTLE_AT_MS[this.Settled];
    return After === undefined ? null : this.ChangedAt + this.IntervalMs + After;
  }

  /** What to compress now: nothing, or the newest picture, and as what. */
  Next(Now: number): { Key: boolean } | null {
    const SettleAt = this.SettleAt();
    const SettleDue = SettleAt !== null && Now >= SettleAt;
    if (!this.Changed && !this.WantsKey && !SettleDue) return null;
    if (!this.HasRoom() || Now < this.PaidUntil - AHEAD_MS) return null;
    if ((this.Changed || this.LimitMs) && !this.WantsKey && Now < this.NotBefore()) return null;
    const Key = this.WantsKey;
    if (!this.Changed && SettleDue) {
      // At a limited rate several can be due by now: one will do.
      do this.Settled += 1;
      while (this.LimitMs && (this.SettleAt() ?? Infinity) <= Now);
    }
    this.Changed = false;
    this.WantsKey = false;
    this.LastAt = Now;
    return { Key };
  }

  /**
   * How long until there may be something to do without anything else happening,
   * or null when only a change or word from the server can bring it.
   */
  WaitMs(Now: number): number | null {
    if (!this.HasRoom()) return null;
    const Due = this.WantsKey ? Now : this.Changed ? this.NotBefore() : this.SettleAt();
    if (Due === null) return null;
    const Limited = this.LimitMs && !this.WantsKey ? this.NotBefore() - Now : 0;
    return Math.max(1, Due - Now, Limited, this.PaidUntil - AHEAD_MS - Now);
  }

  NoteSubmitted(Timestamp: number, Key = false): void {
    this.InEncoder.push({ Timestamp, Key });
  }

  /**
   * The encoder has nothing left to give of what it was handed up to `Timestamp`:
   * a hardware one leaves a frame out, without a word, when it would go over the
   * bandwidth. Answers how many it left out. When that was the newest one, the
   * picture as it is now was never sent.
   */
  NoteLeftOut(Timestamp: number): number {
    const Left = this.InEncoder.length;
    this.TakeOut(Timestamp);
    if (this.InEncoder.length < Left && !this.InEncoder.length) this.Changed = true;
    return Left - this.InEncoder.length;
  }

  /** Those up to `Timestamp` are not coming. One that decoding starts from is still wanted. */
  private TakeOut(Timestamp: number): void {
    const Gone = this.InEncoder.filter((Frame) => Frame.Timestamp <= Timestamp);
    if (Gone.some((Frame) => Frame.Key)) this.WantsKey = true;
    this.InEncoder = this.InEncoder.filter((Frame) => Frame.Timestamp > Timestamp);
  }

  /** A compressed frame came out. Answers its number. */
  NoteOutput(Timestamp: number, Bytes: number, Now: number): number {
    // In order: one handed in earlier and not out by now was left out by the encoder.
    this.InEncoder = this.InEncoder.filter((Frame) => Frame.Timestamp !== Timestamp);
    this.TakeOut(Timestamp);
    this.PaidUntil = Math.max(this.PaidUntil, Now) + (Bytes * 8000) / this.Bitrate;
    this.Sent += 1;
    this.LastBytes = Bytes;
    this.OnTheWay.push({ Seq: this.Sent, Bytes, At: Now });
    return this.Sent;
  }
}

/**
 * Whether two pictures are the same, byte for byte. A blinking cursor is a
 * handful of bytes, so nothing is sampled; compared four at a time, which takes
 * about half a millisecond for a 1080p picture, and stops at the first one that
 * differs.
 */
export function SamePixels(A: Uint8Array, B: Uint8Array): boolean {
  if (A.byteLength !== B.byteLength) return false;
  const Words = A.byteLength >> 2;
  const WordsA = new Int32Array(A.buffer, A.byteOffset, Words);
  const WordsB = new Int32Array(B.buffer, B.byteOffset, Words);
  for (let Index = 0; Index < Words; Index += 1) {
    if (WordsA[Index] !== WordsB[Index]) return false;
  }
  for (let Index = Words * 4; Index < A.byteLength; Index += 1) {
    if (A[Index] !== B[Index]) return false;
  }
  return true;
}
