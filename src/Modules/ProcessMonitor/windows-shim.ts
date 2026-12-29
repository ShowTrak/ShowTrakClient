/**
 * The running-application query, in C#: one EnumWindows pass and one process
 * snapshot, with the JSON built in the shim.
 *
 * It replaced `Get-Process | Where-Object { $_.MainWindowHandle -ne 0 }`, whose
 * cost grows with processes x windows - .NET finds each process's main window
 * with its own full EnumWindows pass - and then ConvertTo-Json on top: tens to
 * hundreds of milliseconds of CPU every three seconds. This walks the windows
 * once and indexes them by process.
 *
 * Which processes are reported is unchanged. A process counts when it owns a
 * main window as .NET's Process.MainWindowHandle defines one: the FIRST visible,
 * unowned top-level window found for it in EnumWindows order. Names come from
 * Process.ProcessName, rows are ordered as Get-Process orders them (name, case
 * insensitively, then id), and nameless processes are skipped, as before.
 *
 * Hung detection deliberately uses IsHungAppWindow rather than Get-Process's
 * `.Responding`. That property is a SendMessageTimeout with a FIVE SECOND
 * timeout per window: a window that has only just stopped pumping messages makes
 * the whole query wait it out, which would blow the host's deadline on the very
 * sample that matters and tear the host down. IsHungAppWindow is the window
 * manager's own verdict (the one that ghosts the window and appends "Not
 * Responding" to its title) and answers immediately.
 *
 * What is looked up for a process (its program, and whether it runs with rights
 * this account does not have) is looked up once, when it first shows a window.
 *
 * Compiled once per host with Add-Type: ~1s the first time, then a method call.
 * C# 5 for the same reason as the audio shim: Windows PowerShell 5.1 compiles
 * with the .NET Framework compiler.
 */
export const WINDOWS_WINDOW_SHIM = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace ShowTrak
{
    public static class ApplicationWindows
    {
        delegate bool EnumWindowsProc(IntPtr window, IntPtr parameter);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool EnumWindows(EnumWindowsProc callback, IntPtr parameter);

        [DllImport("user32.dll")]
        static extern IntPtr GetWindow(IntPtr window, uint command);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool IsWindowVisible(IntPtr window);

        [DllImport("user32.dll")]
        static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool IsHungAppWindow(IntPtr window);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string className, string title);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr OpenProcess(uint access, bool inherit, int processId);

        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder path, ref int length);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern int GetApplicationUserModelId(IntPtr process, ref int length, StringBuilder id);

        [DllImport("advapi32.dll")]
        static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

        [DllImport("advapi32.dll")]
        static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int needed);

        [DllImport("kernel32.dll")]
        static extern IntPtr GetCurrentProcess();

        const uint GW_OWNER = 4;
        const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        const uint TOKEN_QUERY = 8;
        const int TOKEN_ELEVATION = 20;
        const string STORE_HOST = "ApplicationFrameHost";

        class Program { public string Name, Path, AppId; public bool Elevated; }

        // By process id, of the processes that had a window the last time.
        static Dictionary<int, Program> programs = new Dictionary<int, Program>();
        static readonly bool elevated = IsElevated(GetCurrentProcess());

        // What this account may not even ask has rights this account does not have.
        static bool IsElevated(IntPtr process)
        {
            IntPtr token;
            if (!OpenProcessToken(process, TOKEN_QUERY, out token)) return true;
            int value, needed;
            bool answered = GetTokenInformation(token, TOKEN_ELEVATION, out value, 4, out needed);
            CloseHandle(token);
            return !answered || value != 0;
        }

        static string AppIdOf(IntPtr process)
        {
            // Not there before Windows 8.
            try
            {
                int length = 512;
                StringBuilder id = new StringBuilder(length);
                return GetApplicationUserModelId(process, ref length, id) == 0 ? id.ToString() : null;
            }
            catch (EntryPointNotFoundException) { return null; }
        }

        // The windows of Store apps belong to one process of Windows: the app is the
        // process behind the window's content, which changes from app to app.
        static string StoreAppIn(IntPtr window)
        {
            IntPtr content = FindWindowExW(window, IntPtr.Zero, "Windows.UI.Core.CoreWindow", null);
            if (content == IntPtr.Zero) return null;
            uint id;
            GetWindowThreadProcessId(content, out id);
            IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (int)id);
            if (process == IntPtr.Zero) return null;
            string app = AppIdOf(process);
            CloseHandle(process);
            return app;
        }

        static Program LookUp(int id, string name)
        {
            Program program = new Program();
            program.Name = name;
            IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, id);
            program.Elevated = process == IntPtr.Zero || IsElevated(process);
            if (process == IntPtr.Zero) return program;
            int length = 32768;
            StringBuilder path = new StringBuilder(length);
            if (QueryFullProcessImageNameW(process, 0, path, ref length)) program.Path = path.ToString();
            program.AppId = AppIdOf(process);
            CloseHandle(process);
            return program;
        }


        public static int ForegroundProcessId()
        {
            IntPtr window = GetForegroundWindow();
            if (window == IntPtr.Zero) return 0;
            uint processId;
            GetWindowThreadProcessId(window, out processId);
            return (int)processId;
        }

        public static bool IsHung(IntPtr window)
        {
            return window != IntPtr.Zero && IsHungAppWindow(window);
        }

        // Process id -> its main window, as Process.MainWindowHandle picks it: the
        // first visible, unowned top-level window in EnumWindows order.
        public static Dictionary<int, IntPtr> MainWindows()
        {
            Dictionary<int, IntPtr> found = new Dictionary<int, IntPtr>();
            EnumWindowsProc callback = delegate (IntPtr window, IntPtr parameter)
            {
                if (GetWindow(window, GW_OWNER) != IntPtr.Zero) return true;
                if (!IsWindowVisible(window)) return true;
                uint processId;
                GetWindowThreadProcessId(window, out processId);
                if (processId != 0 && !found.ContainsKey((int)processId)) found[(int)processId] = window;
                return true;
            };
            EnumWindows(callback, IntPtr.Zero);
            GC.KeepAlive(callback);
            return found;
        }

        static string Name(Process process)
        {
            try { return process.ProcessName; } catch { return null; }
        }

        static int CompareProcesses(Process left, Process right)
        {
            int byName = String.Compare(Name(left), Name(right), StringComparison.OrdinalIgnoreCase);
            if (byName != 0) return byName;
            return left.Id.CompareTo(right.Id);
        }

        static string Json(string value)
        {
            if (value == null) return "null";
            StringBuilder sb = new StringBuilder("\\"");
            foreach (char c in value)
            {
                if (c == '\\\\') sb.Append("\\\\\\\\");
                else if (c == '"') sb.Append("\\\\\\"");
                else if (c < ' ') sb.Append("\\\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
            return sb.Append('"').ToString();
        }

        // {"Processes":[{"Name":..,"Responding":..,"Administrator":..,"Path":..,"AppId":..}],"Foreground":..,"Shim":true}
        public static string Query()
        {
            Dictionary<int, IntPtr> windows = MainWindows();
            int foregroundId = ForegroundProcessId();
            string foreground = null;
            Process[] processes = Process.GetProcesses();
            Array.Sort(processes, CompareProcesses);
            StringBuilder rows = new StringBuilder();
            Dictionary<int, Program> known = new Dictionary<int, Program>();
            foreach (Process process in processes)
            {
                try
                {
                    int id = process.Id;
                    string name = Name(process);
                    if (id == foregroundId && foregroundId > 0) foreground = name;
                    IntPtr window;
                    if (!windows.TryGetValue(id, out window)) continue;
                    if (String.IsNullOrEmpty(name)) continue;
                    string responding;
                    try { responding = IsHungAppWindow(window) ? "false" : "true"; }
                    catch { responding = "null"; }
                    Program program;
                    if (!programs.TryGetValue(id, out program) || program.Name != name) program = LookUp(id, name);
                    if (name == STORE_HOST) program.AppId = StoreAppIn(window);
                    known[id] = program;
                    if (rows.Length > 0) rows.Append(',');
                    rows.Append("{\\"Name\\":").Append(Json(name))
                        .Append(",\\"Responding\\":").Append(responding);
                    if (program.Elevated && !elevated) rows.Append(",\\"Administrator\\":true");
                    if (program.Path != null) rows.Append(",\\"Path\\":").Append(Json(program.Path));
                    if (program.AppId != null) rows.Append(",\\"AppId\\":").Append(Json(program.AppId));
                    rows.Append('}');
                }
                catch { }
                finally { process.Dispose(); }
            }
            programs = known;
            if (foreground == null && foregroundId > 0)
            {
                // Started between the window walk and the snapshot.
                try { using (Process owner = Process.GetProcessById(foregroundId)) { foreground = owner.ProcessName; } }
                catch { foreground = null; }
            }
            if (foreground != null && foreground.Length == 0) foreground = null;
            return "{\\"Processes\\":[" + rows.ToString() + "],\\"Foreground\\":" + Json(foreground) + ",\\"Shim\\":true}";
        }
    }
}
`;
