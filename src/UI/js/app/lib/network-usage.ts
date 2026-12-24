/**
 * The Network tab's numbers: rates over a rolling window, worked out from the
 * running totals the main process answers with once a second.
 *
 * Pure, so it is tested without a window; ../network-tab.ts paints it.
 */
import type { NetworkUsage } from '@showtrak/protocol/client';

/** What the graph covers. */
export const WINDOW_MS = 60_000;
/** What "now" is averaged over: one second alone jumps about too much to read. */
export const RECENT_MS = 5_000;

export type Direction = 'Received' | 'Sent';

/** One stretch between two readings, in bytes per second. */
export interface UsageRate {
  /** When it ended, on the readings' clock. */
  At: number;
  Received: number;
  Sent: number;
}

/**
 * The readings with `Next` added and those the window has left behind dropped,
 * but for the last of them: the rate at the window's edge is measured from it.
 */
export function AddReading(
  Readings: readonly NetworkUsage[],
  Next: NetworkUsage
): readonly NetworkUsage[] {
  const Last = Readings.at(-1);
  if (Last && Next.At <= Last.At) return Readings;
  const All = [...Readings, Next];
  const Inside = All.findIndex((Reading) => Reading.At > Next.At - WINDOW_MS);
  return All.slice(Math.max(0, Inside - 1));
}

function rateBetween(From: NetworkUsage, To: NetworkUsage, Way: Direction): number {
  const Seconds = (To.At - From.At) / 1000;
  return Seconds > 0 ? Math.max(0, To[Way] - From[Way]) / Seconds : 0;
}

/** The rate over each stretch between two readings, oldest first. */
export function GetRates(Readings: readonly NetworkUsage[]): UsageRate[] {
  return Readings.slice(1).map((To, Index) => {
    const From = Readings[Index] ?? To;
    return {
      At: To.At,
      Received: rateBetween(From, To, 'Received'),
      Sent: rateBetween(From, To, 'Sent'),
    };
  });
}

/**
 * The average rate over the last `Ms`, or over as much of it as there is. Null
 * before there are two readings to compare.
 */
export function GetAverageRate(
  Readings: readonly NetworkUsage[],
  Way: Direction,
  Ms: number
): number | null {
  const Last = Readings.at(-1);
  if (!Last || Readings.length < 2) return null;
  // The readings are a second apart, give or take: the nearest one will do.
  const From = Readings.filter((Reading) => Reading.At <= Last.At - Ms + 500).at(-1) ?? Readings[0];
  return From ? rateBetween(From, Last, Way) : null;
}

/** `Value` in the largest unit that keeps it at 1 or more, to about three figures. */
function scaled(Value: number, Step: number, Units: readonly string[]): string {
  let Left = Value;
  let Unit = 0;
  // Judged as it will be shown, or 999.9 would read "1000" of the smaller unit.
  while (Math.round(Left) >= Step && Unit < Units.length - 1) {
    Left /= Step;
    Unit += 1;
  }
  const Decimals = Unit === 0 || Left >= 99.95 ? 0 : 1;
  return `${Left.toFixed(Decimals)} ${Units[Unit] ?? ''}`;
}

/** A rate as network equipment gives it: bits per second, in thousands. */
export function FormatRate(BytesPerSecond: number | null): string {
  if (BytesPerSecond === null) return '-';
  return scaled(BytesPerSecond * 8, 1000, ['b/s', 'kb/s', 'Mb/s', 'Gb/s']);
}

/** A line of the graph's scale: a rate that is a round number to begin with. */
export function FormatScale(BytesPerSecond: number): string {
  return FormatRate(BytesPerSecond).replace('.0 ', ' ');
}

/** An amount of data, counted as ShowTrak Server counts it. */
export function FormatBytes(Bytes: number): string {
  return scaled(Bytes, 1024, ['B', 'KB', 'MB', 'GB', 'TB']);
}

/** The least the graph's scale covers, so that an idle connection looks idle. */
const LOWEST_TOP_BITS = 10_000;

/** The top of the graph's scale, in bytes per second: a round number of bits, above the highest rate. */
export function GetScaleTop(Rates: readonly UsageRate[]): number {
  const Highest = Math.max(0, ...Rates.flatMap((Rate) => [Rate.Received, Rate.Sent])) * 8;
  let Decade = LOWEST_TOP_BITS;
  while (Decade * 10 < Highest) Decade *= 10;
  const Top = [1, 2, 5, 10].map((Step) => Step * Decade).find((Bits) => Bits >= Highest);
  return (Top ?? Decade * 10) / 8;
}

/** How far across the graph a moment is: 0 is a window ago, 1 the last reading. */
export function GetPosition(At: number, LastAt: number): number {
  return 1 - (LastAt - At) / WINDOW_MS;
}

/** The rate nearest to a point `Position` of the way across the graph. */
export function GetRateAt(Rates: readonly UsageRate[], Position: number): UsageRate | null {
  const LastAt = Rates.at(-1)?.At ?? 0;
  let Nearest: UsageRate | null = null;
  let Distance = Infinity;
  for (const Rate of Rates) {
    const Across = GetPosition(Rate.At, LastAt);
    const Away = Math.abs(Across - Position);
    if (Across < 0 || Away >= Distance) continue;
    Nearest = Rate;
    Distance = Away;
  }
  return Nearest;
}

/**
 * One direction's line and the area under it, as SVG paths on a graph `Width`
 * by `Height`. Both empty until there is a rate to draw.
 */
export function GetGraphPaths(
  Readings: readonly NetworkUsage[],
  Way: Direction,
  Width: number,
  Height: number
): { line: string; area: string } {
  const Rates = GetRates(Readings);
  const [First] = Readings;
  const [Opening] = Rates;
  const Last = Rates.at(-1);
  if (!First || !Opening || !Last) return { line: '', area: '' };
  const Top = GetScaleTop(Rates);
  // From where the first stretch began, so one second is already a line.
  const Points = [{ ...Opening, At: First.At }, ...Rates].map((Rate) => {
    const X = GetPosition(Rate.At, Last.At) * Width;
    const Y = Height - (Rate[Way] / Top) * Height;
    return { X: X.toFixed(1), Y: Y.toFixed(1) };
  });
  const Line = Points.map(({ X, Y }) => `${X} ${Y}`).join(' L');
  const Start = Points[0]?.X ?? '0';
  const End = Points.at(-1)?.X ?? '0';
  return { line: `M${Line}`, area: `M${Start} ${Height} L${Line} L${End} ${Height} Z` };
}
