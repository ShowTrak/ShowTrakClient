// What a quality preset comes to for one monitor: the size of the picture, how
// often, how much bandwidth, and what kind of H.264 that is. The figures are the
// ones in docs/remote-desktop.md (ShowTrak-Protocol).
import type { RemoteDesktopPreset } from '@showtrak/protocol';
import type { CaptureSettings } from '../../../UI/types/remote-desktop-capture';

interface PresetFigures {
  /** The box a landscape picture fits in; a portrait one has it on its side. */
  Long: number;
  Short: number;
  Fps: number;
  Bitrate: number;
}

const PRESETS: Record<RemoteDesktopPreset, PresetFigures> = {
  sharp: { Long: 2560, Short: 1440, Fps: 30, Bitrate: 8_000_000 },
  balanced: { Long: 1920, Short: 1080, Fps: 20, Bitrate: 3_000_000 },
  low: { Long: 1280, Short: 720, Fps: 10, Bitrate: 800_000 },
  minimal: { Long: 960, Short: 540, Fps: 4, Bitrate: 300_000 },
};

export function IsPreset(Value: unknown): Value is RemoteDesktopPreset {
  return typeof Value === 'string' && Object.hasOwn(PRESETS, Value);
}

export interface PixelSize {
  Width: number;
  Height: number;
}

/** The monitor's shape in the preset's box: never enlarged, and even both ways. */
export function FitPicture(Screen: PixelSize, Preset: RemoteDesktopPreset): PixelSize {
  const { Long, Short } = PRESETS[Preset];
  const Portrait = Screen.Height > Screen.Width;
  const Scale = Math.min(
    1,
    (Portrait ? Short : Long) / Screen.Width,
    (Portrait ? Long : Short) / Screen.Height
  );
  // H.264 stores colour for every second pixel, so an odd side has half of one.
  const Even = (Side: number): number => Math.max(2, 2 * Math.floor((Side * Scale) / 2 + 1e-6));
  return { Width: Even(Screen.Width), Height: Even(Screen.Height) };
}

// H.264 levels: the largest picture, and the most per second, each allows
// (counted in blocks of 16 by 16 pixels; table A-1 of the standard).
const LEVELS = [
  { Hex: '1f', Frame: 3600, Second: 108_000 },
  { Hex: '28', Frame: 8192, Second: 245_760 },
  { Hex: '2a', Frame: 8704, Second: 522_240 },
  { Hex: '32', Frame: 22_080, Second: 589_824 },
  { Hex: '33', Frame: 36_864, Second: 983_040 },
];

/** The WebCodecs name of the smallest H.264 High level that holds this picture. */
export function CodecFor(Size: PixelSize, Fps: number): string {
  const Frame = Math.ceil(Size.Width / 16) * Math.ceil(Size.Height / 16);
  const Level =
    LEVELS.find((Entry) => Frame <= Entry.Frame && Frame * Fps <= Entry.Second) ?? LEVELS.at(-1)!;
  return `avc1.6400${Level.Hex}`;
}

/** Everything the capturing page is told about a preset on this monitor. */
export function SettingsFor(Screen: PixelSize, Preset: RemoteDesktopPreset): CaptureSettings {
  const { Fps, Bitrate } = PRESETS[Preset];
  const Size = FitPicture(Screen, Preset);
  return {
    ...Size,
    Codec: CodecFor(Size, Fps),
    Fps,
    Bitrate,
    MaxUnacknowledged: Math.max(3, Math.ceil(Fps * 0.4)),
  };
}
