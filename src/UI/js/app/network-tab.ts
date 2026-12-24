/**
 * The Network tab: what ShowTrak Client itself sends and receives, as a graph
 * of the last minute and the figures behind it.
 *
 * The totals are asked for once a second for as long as the window is open,
 * whichever tab is showing, so the graph already has something on it when
 * somebody gets there. With the window closed nothing is measured at all.
 */
import type { NetworkUsage } from '@showtrak/protocol/client';
import {
  AddReading,
  FormatBytes,
  FormatRate,
  FormatScale,
  GetAverageRate,
  GetGraphPaths,
  GetPosition,
  GetRateAt,
  GetRates,
  GetScaleTop,
  RECENT_MS,
  WINDOW_MS,
} from './lib/network-usage';
import { byId, onOnly, setText } from './lib/dom';

const READ_EVERY_MS = 1000;

/**
 * The graph's own units; CSS stretches it to fit. Its viewBox (index.html) is one
 * taller at each end, so a line at nothing or at the top keeps its full width.
 */
const GRAPH_WIDTH = 450;
const GRAPH_HEIGHT = 120;

/** What each direction is painted into. */
const DIRECTIONS = [
  {
    Way: 'Received',
    Now: 'NETWORK_RECEIVED_NOW',
    Average: 'NETWORK_RECEIVED_AVERAGE',
    Peak: 'NETWORK_RECEIVED_PEAK',
    Total: 'NETWORK_RECEIVED_TOTAL',
    Line: 'NETWORK_RECEIVED_LINE',
    Area: 'NETWORK_RECEIVED_AREA',
    Marked: 'NETWORK_RECEIVED_MARKED',
  },
  {
    Way: 'Sent',
    Now: 'NETWORK_SENT_NOW',
    Average: 'NETWORK_SENT_AVERAGE',
    Peak: 'NETWORK_SENT_PEAK',
    Total: 'NETWORK_SENT_TOTAL',
    Line: 'NETWORK_SENT_LINE',
    Area: 'NETWORK_SENT_AREA',
    Marked: 'NETWORK_SENT_MARKED',
  },
] as const;

let Readings: readonly NetworkUsage[] = [];
/** Where the pointer is across the graph, from 0 to 1, or null when it is not on it. */
let Pointed: number | null = null;

function RenderFigures(): void {
  const Rates = GetRates(Readings);
  const Last = Readings.at(-1);
  for (const { Way, Now, Average, Peak, Total } of DIRECTIONS) {
    const Highest = Rates.length > 0 ? Math.max(...Rates.map((Rate) => Rate[Way])) : null;
    setText(byId(Now), FormatRate(GetAverageRate(Readings, Way, RECENT_MS)));
    setText(byId(Average), FormatRate(GetAverageRate(Readings, Way, WINDOW_MS)));
    setText(byId(Peak), FormatRate(Highest));
    setText(byId(Total), Last ? FormatBytes(Last[Way]) : '-');
  }
}

function RenderGraph(): void {
  const Top = GetScaleTop(GetRates(Readings));
  setText(byId('NETWORK_SCALE_TOP'), FormatScale(Top));
  setText(byId('NETWORK_SCALE_MIDDLE'), FormatScale(Top / 2));
  for (const { Way, Line, Area } of DIRECTIONS) {
    const Paths = GetGraphPaths(Readings, Way, GRAPH_WIDTH, GRAPH_HEIGHT);
    byId(Line)?.setAttribute('d', Paths.line);
    byId(Area)?.setAttribute('d', Paths.area);
  }
}

/** The figures for the second under the pointer: a later one each second, as the graph moves on. */
function RenderPointed(): void {
  const Rates = GetRates(Readings);
  const Marker = byId('NETWORK_MARKER');
  const Rate = Pointed === null ? null : GetRateAt(Rates, Pointed);
  const LastAt = Rates.at(-1)?.At ?? 0;
  if (!Marker) return;
  Marker.hidden = Rate === null;
  if (!Rate) return;
  const Across = GetPosition(Rate.At, LastAt);
  Marker.style.left = `${(Across * 100).toFixed(2)}%`;
  Marker.classList.toggle('is-flipped', Across > 0.5);
  const Ago = Math.round((LastAt - Rate.At) / 1000);
  setText(byId('NETWORK_MARKER_TIME'), Ago === 0 ? 'Now' : `${Ago} s ago`);
  for (const { Way, Marked } of DIRECTIONS) setText(byId(Marked), FormatRate(Rate[Way]));
}

function Render(): void {
  RenderFigures();
  RenderGraph();
  RenderPointed();
}

async function Read(): Promise<void> {
  try {
    const [Err, Usage] = (await window.API.GetNetworkUsage()) || [];
    if (Err || !Usage) return;
    Readings = AddReading(Readings, Usage);
    Render();
  } catch {
    // Asked again in a second.
  }
}

export function BindNetworkUsage(): void {
  const Plot = byId('NETWORK_PLOT');
  onOnly(Plot, 'pointermove', (Event) => {
    const Box = (Plot as HTMLElement).getBoundingClientRect();
    Pointed = ((Event as PointerEvent).clientX - Box.left) / Box.width;
    RenderPointed();
  });
  onOnly(Plot, 'pointerleave', () => {
    Pointed = null;
    RenderPointed();
  });
  Render();
  void Read();
  setInterval(() => void Read(), READ_EVERY_MS);
}
