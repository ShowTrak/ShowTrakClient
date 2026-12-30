// Where each monitor is on the Windows desktop.
//
// WMI says which monitors there are, and Electron which screens, but neither says
// which monitor shows which screen. Windows itself does: EnumDisplayDevices gives
// each part of the desktop with the monitor on it (by the same device path as
// WMI), and EnumDisplaySettings where that part is, in pixels.
//
// C# 5 for the same reason as the other shims: Windows PowerShell 5.1 compiles
// with the .NET Framework compiler. Compiled once per host, and only on a machine
// where there is something to tell apart.
import { Hosts, RunPowerShell, type PowerShellPrelude } from '../PowerShell';

export interface MonitorPosition {
  X: number;
  Y: number;
}

const WINDOWS_LAYOUT_SHIM = `
using System;
using System.Runtime.InteropServices;
using System.Text;

namespace ShowTrak
{
    public static class ScreenLayout
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct DisplayDevice
        {
            public int Size;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Name;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
            public uint State;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Id;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Key;
        }

        // DEVMODEW, as far as the position; the rest is room for Windows to fill.
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct DeviceMode
        {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Name;
            public ushort SpecVersion, DriverVersion, Size, DriverExtra;
            public uint Fields;
            public int X, Y;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 136)] public byte[] Rest;
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool EnumDisplayDevicesW(string device, uint index, ref DisplayDevice found, uint flags);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool EnumDisplaySettingsW(string device, int mode, ref DeviceMode found);

        static DisplayDevice New() { var d = new DisplayDevice(); d.Size = Marshal.SizeOf(typeof(DisplayDevice)); return d; }

        // One line per monitor in use: "x,y,device path".
        public static string Query()
        {
            var lines = new StringBuilder();
            var part = New();
            for (uint i = 0; EnumDisplayDevicesW(null, i, ref part, 0); i++, part = New())
            {
                if ((part.State & 1) == 0) continue; // not part of the desktop
                var mode = new DeviceMode();
                mode.Size = (ushort)Marshal.SizeOf(typeof(DeviceMode));
                if (!EnumDisplaySettingsW(part.Name, -1, ref mode)) continue;
                var monitor = New();
                for (uint j = 0; EnumDisplayDevicesW(part.Name, j, ref monitor, 1); j++, monitor = New())
                    if ((monitor.State & 1) != 0)
                        lines.Append(mode.X).Append(',').Append(mode.Y).Append(',').Append(monitor.Id).Append('\\n');
            }
            return lines.ToString();
        }
    }
}
`;

const PRELUDE: PowerShellPrelude = {
  Key: 'ShowTrak.ScreenLayout',
  Script:
    "if (-not ('ShowTrak.ScreenLayout' -as [type])) { " +
    `Add-Type -ErrorAction Stop -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(WINDOWS_LAYOUT_SHIM, 'utf8').toString('base64')}'))) }`,
  ExtraTimeoutMs: 15000,
};

/**
 * One spelling for a monitor's two names: WMI's instance
 * "DISPLAY\DEL41A8\5&1234&0&UID4353_0" and the device path
 * "\\?\DISPLAY#DEL41A8#5&1234&0&UID4353#{e6f07b5f-…}".
 */
export function MonitorKey(Name: string): string {
  return Name.replace(/^\\\\\?\\/, '')
    .replace(/#\{[^}]*\}$/, '')
    .replace(/_\d+$/, '')
    .replaceAll('#', '\\')
    .toUpperCase();
}

export function ParseWindowsLayout(Output: string): Map<string, MonitorPosition> {
  const Layout = new Map<string, MonitorPosition>();
  for (const Line of Output.split(/\r?\n/)) {
    const Match = /^(-?\d+),(-?\d+),(.+)$/.exec(Line.trim());
    if (Match) Layout.set(MonitorKey(Match[3]!), { X: Number(Match[1]), Y: Number(Match[2]) });
  }
  return Layout;
}

/** The position of every monitor in use, by MonitorKey; empty when it cannot be told. */
export async function GetWindowsLayout(): Promise<Map<string, MonitorPosition>> {
  const [Error_, Output] = await RunPowerShell(Hosts.Wmi, '[ShowTrak.ScreenLayout]::Query()', {
    TimeoutMs: 10000,
    Native: { Op: 'screen-layout' },
    Prelude: PRELUDE,
    Fallback: false,
  });
  return ParseWindowsLayout(Error_ || Output === null ? '' : Output);
}
