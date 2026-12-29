/**
 * The service list, in C#: one EnumServicesStatusEx call, which has everything
 * that moves (state, process, exit codes) for every service this account may see.
 * A call is about 1.3 ms of CPU for 270 services on Windows 11, where
 * `Get-Service` takes 15 to 60 ms (and has no process or exit code) and
 * Win32_Service up to 2.4 s.
 *
 * What rarely moves, how a service starts, is read from the registry (10 ms of
 * CPU) at most once in `configSeconds`, or at once for a service not seen before.
 * The registry also has the few services whose configuration the service manager
 * refuses to an ordinary account.
 *
 * Services whose permissions keep this account out are simply missing from the
 * enumeration. They are the ones in the registry that the service manager, asked
 * by name, says exist and may not be opened. An entry it does not know is a
 * leftover of something uninstalled, and is not reported.
 *
 * C# 5, like the other shims: Windows PowerShell compiles with the .NET Framework
 * compiler. One line for each service, tab-separated: name, display name, type,
 * state (0: hidden), process, exit code, the service's own exit code, start,
 * delayed (-1: unknown).
 */
export const WINDOWS_SERVICES_SHIM = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;

namespace ShowTrak
{
    public static class ServiceList
    {
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr OpenSCManagerW(string machine, string database, uint access);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr OpenServiceW(IntPtr manager, string name, uint access);

        [DllImport("advapi32.dll")]
        static extern bool CloseServiceHandle(IntPtr handle);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool EnumServicesStatusExW(IntPtr manager, int level, uint type, uint state,
            IntPtr buffer, int size, out int needed, out int count, ref int resume, string group);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool GetServiceDisplayNameW(IntPtr manager, string name, StringBuilder text, ref int length);

        [StructLayout(LayoutKind.Sequential)]
        struct Entry
        {
            public IntPtr Name, DisplayName;
            public uint Type, State, Accepts, ExitCode, SpecificExitCode, CheckPoint, WaitHint, Pid, Flags;
        }

        class Config { public int Type, Start, Delayed; }

        const int ERROR_ACCESS_DENIED = 5;
        const int ERROR_MORE_DATA = 234;

        static Dictionary<string, Config> configs;
        static int configsReadAt;

        static int Number(RegistryKey key, string name)
        {
            object value = key.GetValue(name);
            return value is int ? (int)value : -1;
        }

        static Dictionary<string, Config> ReadConfigs()
        {
            Dictionary<string, Config> found = new Dictionary<string, Config>(StringComparer.OrdinalIgnoreCase);
            using (RegistryKey root = Registry.LocalMachine.OpenSubKey("SYSTEM\\CurrentControlSet\\Services"))
            {
                foreach (string name in root.GetSubKeyNames())
                {
                    try
                    {
                        using (RegistryKey key = root.OpenSubKey(name))
                        {
                            if (key == null) continue;
                            Config config = new Config();
                            config.Type = Number(key, "Type");
                            if (config.Type < 0 || (config.Type & 0x30) == 0) continue;
                            // A per-user service's template: only its instances run.
                            if ((config.Type & 0xC0) == 0x40) continue;
                            config.Start = Number(key, "Start");
                            config.Delayed = Number(key, "DelayedAutostart");
                            found[name] = config;
                        }
                    }
                    catch { }
                }
            }
            return found;
        }

        static string Clean(string text)
        {
            if (text == null) return "";
            StringBuilder sb = new StringBuilder(text.Length);
            foreach (char c in text) sb.Append(c < ' ' ? ' ' : c);
            return sb.ToString();
        }

        static void Row(StringBuilder rows, string name, string display, long type, long state, long pid, long exit, long specific, Config config)
        {
            rows.Append(Clean(name)).Append('\t').Append(Clean(display)).Append('\t').Append(type).Append('\t')
                .Append(state).Append('\t').Append(pid).Append('\t').Append(exit).Append('\t').Append(specific).Append('\t')
                .Append(config == null ? -1 : config.Start).Append('\t').Append(config == null ? -1 : config.Delayed).Append('\n');
        }

        public static string Query(int configSeconds)
        {
            IntPtr manager = OpenSCManagerW(null, null, 5);
            if (manager == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
            IntPtr buffer = IntPtr.Zero;
            try
            {
                int size = 262144, needed, count, resume;
                for (int attempt = 0; ; attempt++)
                {
                    buffer = Marshal.AllocHGlobal(size);
                    resume = 0;
                    if (EnumServicesStatusExW(manager, 0, 0x30, 3, buffer, size, out needed, out count, ref resume, null)) break;
                    int error = Marshal.GetLastWin32Error();
                    if (error != ERROR_MORE_DATA || attempt == 5) throw new System.ComponentModel.Win32Exception(error);
                    Marshal.FreeHGlobal(buffer);
                    buffer = IntPtr.Zero;
                    size += needed + 65536;
                }
                int step = Marshal.SizeOf(typeof(Entry));
                Entry[] entries = new Entry[count];
                string[] names = new string[count];
                HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                int now = Environment.TickCount;
                bool stale = configs == null || unchecked(now - configsReadAt) >= configSeconds * 1000;
                for (int index = 0; index < count; index++)
                {
                    entries[index] = (Entry)Marshal.PtrToStructure(new IntPtr(buffer.ToInt64() + (long)index * step), typeof(Entry));
                    names[index] = Marshal.PtrToStringUni(entries[index].Name);
                    seen.Add(names[index]);
                    if (!stale && !configs.ContainsKey(names[index])) stale = true;
                }
                if (stale)
                {
                    configs = ReadConfigs();
                    configsReadAt = now;
                    // Unreadable there: remembered as such, not looked for again on every call.
                    foreach (string name in names) if (!configs.ContainsKey(name)) configs[name] = null;
                }
                StringBuilder rows = new StringBuilder();
                int total = count;
                for (int index = 0; index < count; index++)
                {
                    Entry entry = entries[index];
                    string name = names[index];
                    Config config = configs[name];
                    Row(rows, name, Marshal.PtrToStringUni(entry.DisplayName), entry.Type, entry.State, entry.Pid, entry.ExitCode, entry.SpecificExitCode, config);
                }
                foreach (KeyValuePair<string, Config> known in configs)
                {
                    if (known.Value == null || seen.Contains(known.Key)) continue;
                    IntPtr service = OpenServiceW(manager, known.Key, 4);
                    int error = Marshal.GetLastWin32Error();
                    if (service != IntPtr.Zero) { CloseServiceHandle(service); continue; }
                    if (error != ERROR_ACCESS_DENIED) continue;
                    int length = 512;
                    StringBuilder display = new StringBuilder(length);
                    if (!GetServiceDisplayNameW(manager, known.Key, display, ref length)) display.Length = 0;
                    Row(rows, known.Key, display.ToString(), known.Value.Type, 0, 0, 0, 0, known.Value);
                    total++;
                }
                return "services " + total + "\n" + rows.ToString() + "end";
            }
            finally
            {
                if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
                CloseServiceHandle(manager);
            }
        }
    }
}
`;
