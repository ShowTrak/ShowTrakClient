/**
 * Closing, ending and opening an application, in C#. Compiled when it is first
 * needed, in the Desktop host, or in a PowerShell of its own that runs as
 * administrator: nothing in it has to be typed into a script but the name.
 *
 * Each call answers one line: `ok` and process numbers, or `error` and Windows'
 * own number for it.
 *
 * C# 5, like the other shims.
 */
export const WINDOWS_CONTROL_SHIM = String.raw`
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace ShowTrak
{
    public static class ApplicationControl
    {
        delegate bool EnumWindowsProc(IntPtr window, IntPtr parameter);

        [DllImport("user32.dll")]
        static extern bool EnumWindows(EnumWindowsProc callback, IntPtr parameter);
        [DllImport("user32.dll")]
        static extern IntPtr GetWindow(IntPtr window, uint command);
        [DllImport("user32.dll")]
        static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")]
        static extern bool IsWindowEnabled(IntPtr window);
        [DllImport("user32.dll")]
        static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string className, string title);
        [DllImport("user32.dll", SetLastError = true)]
        static extern bool PostMessageW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
        [DllImport("kernel32.dll")]
        static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);
        [DllImport("advapi32.dll")]
        static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("userenv.dll")]
        static extern bool CreateEnvironmentBlock(out IntPtr block, IntPtr token, bool inherit);
        [DllImport("userenv.dll")]
        static extern bool DestroyEnvironmentBlock(IntPtr block);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcessW(string program, StringBuilder commandLine, IntPtr processAttributes,
            IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string folder,
            ref StartupInfo startup, out ProcessInformation created);

        [StructLayout(LayoutKind.Sequential)]
        struct StartupInfo
        {
            public int Size;
            public IntPtr Reserved, Desktop, Title;
            public int X, Y, Width, Height, Columns, Rows, Fill, Flags;
            public short ShowWindow, ReservedSize;
            public IntPtr Reserved2, Input, Output, Error;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct ProcessInformation { public IntPtr Process, Thread; public int ProcessId, ThreadId; }

        [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IApplicationActivationManager
        {
            [PreserveSig]
            int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string id, [MarshalAs(UnmanagedType.LPWStr)] string arguments, int options, out int processId);
        }

        [ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
        class ApplicationActivationManager { }

        const uint GW_OWNER = 4;
        const uint WM_CLOSE = 0x10;
        const uint TOKEN_ALL_NEEDED = 0xE;
        const uint CREATE_NEW_CONSOLE = 0x10;
        const uint NORMAL_PRIORITY = 0x20;
        const uint CREATE_UNICODE_ENVIRONMENT = 0x400;
        const string STORE_HOST = "ApplicationFrameHost";

        // The windows the list counts by: visible, of no other window.
        static List<KeyValuePair<IntPtr, int>> WindowsOf(string name)
        {
            List<KeyValuePair<IntPtr, int>> found = new List<KeyValuePair<IntPtr, int>>();
            Dictionary<int, bool> named = new Dictionary<int, bool>();
            EnumWindowsProc callback = delegate (IntPtr window, IntPtr parameter)
            {
                if (GetWindow(window, GW_OWNER) != IntPtr.Zero || !IsWindowVisible(window)) return true;
                int id = OwnerOf(window);
                bool isNamed;
                if (!named.TryGetValue(id, out isNamed))
                {
                    try { using (Process process = Process.GetProcessById(id)) { isNamed = String.Equals(process.ProcessName.Trim(), name, StringComparison.OrdinalIgnoreCase); } }
                    catch { isNamed = false; }
                    named[id] = isNamed;
                }
                if (isNamed) found.Add(new KeyValuePair<IntPtr, int>(window, id));
                return true;
            };
            EnumWindows(callback, IntPtr.Zero);
            GC.KeepAlive(callback);
            return found;
        }

        static int OwnerOf(IntPtr window)
        {
            uint id;
            GetWindowThreadProcessId(window, out id);
            return (int)id;
        }

        static string Answer(int error, IEnumerable<int> ids)
        {
            return error != 0 ? "error " + error : "ok " + String.Join(" ", new List<int>(ids).ConvertAll(delegate (int id) { return id.ToString(); }).ToArray());
        }

        // A window that waits for its own question to be answered takes no other.
        public static string Close(string name)
        {
            HashSet<int> ids = new HashSet<int>();
            int error = 0;
            // Windows' own process around Store apps stays: nobody has to wait for it.
            bool stays = String.Equals(name, STORE_HOST, StringComparison.OrdinalIgnoreCase);
            foreach (KeyValuePair<IntPtr, int> found in WindowsOf(name))
            {
                if (!stays) ids.Add(found.Value);
                if (!IsWindowEnabled(found.Key)) continue;
                if (!PostMessageW(found.Key, WM_CLOSE, IntPtr.Zero, IntPtr.Zero) && Marshal.GetLastWin32Error() == 5) error = 5;
            }
            return Answer(error, ids);
        }

        // The windows of Store apps all belong to one process of Windows: the apps are
        // the processes behind their content.
        public static string End(string name)
        {
            HashSet<int> ids = new HashSet<int>();
            foreach (KeyValuePair<IntPtr, int> found in WindowsOf(name))
            {
                IntPtr content = String.Equals(name, STORE_HOST, StringComparison.OrdinalIgnoreCase) ? FindWindowExW(found.Key, IntPtr.Zero, "Windows.UI.Core.CoreWindow", null) : IntPtr.Zero;
                ids.Add(content == IntPtr.Zero ? found.Value : OwnerOf(content));
            }
            int error = 0;
            foreach (int id in ids)
            {
                try { using (Process process = Process.GetProcessById(id)) { process.Kill(); } }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
                catch (Win32Exception failure) { error = failure.NativeErrorCode; }
            }
            return Answer(error, ids);
        }

        // CreateProcess and not the shell: that would ask whoever is there to approve a
        // program that wants to run as administrator, this answers that it does (740).
        // With the environment and the priority it has when opened from the desktop.
        public static string Open(string path, string folder)
        {
            IntPtr token, block = IntPtr.Zero;
            if (OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_NEEDED, out token))
            {
                if (!CreateEnvironmentBlock(out block, token, false)) block = IntPtr.Zero;
                CloseHandle(token);
            }
            StartupInfo startup = new StartupInfo();
            startup.Size = Marshal.SizeOf(typeof(StartupInfo));
            ProcessInformation created;
            bool done = CreateProcessW(path, new StringBuilder("\"" + path + "\""), IntPtr.Zero, IntPtr.Zero, false,
                CREATE_NEW_CONSOLE | NORMAL_PRIORITY | CREATE_UNICODE_ENVIRONMENT, block, folder, ref startup, out created);
            int error = done ? 0 : Marshal.GetLastWin32Error();
            if (block != IntPtr.Zero) DestroyEnvironmentBlock(block);
            if (!done) return "error " + error;
            CloseHandle(created.Process);
            CloseHandle(created.Thread);
            return "ok " + created.ProcessId;
        }

        public static string Activate(string appId)
        {
            int id;
            int result = ((IApplicationActivationManager)new ApplicationActivationManager()).ActivateApplication(appId, null, 0, out id);
            return result < 0 ? "error " + result : "ok " + id;
        }
    }
}
`;
