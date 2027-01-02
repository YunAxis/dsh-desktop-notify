// Windows 11 unpackaged toast activator. Compile with the inbox .NET Framework compiler.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

[assembly: ComVisible(false)]

[ComVisible(true), Guid("53E31837-6600-4A81-9395-75CFFE746F94"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface INotificationActivationCallback
{
    void Activate([MarshalAs(UnmanagedType.LPWStr)] string app, [MarshalAs(UnmanagedType.LPWStr)] string args, IntPtr input, uint count);
}

[ComVisible(true), Guid("00000001-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IClassFactory
{
    [PreserveSig] int CreateInstance(IntPtr outer, ref Guid iid, out IntPtr result);
    [PreserveSig] int LockServer(int locked);
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class DesktopActivator : IClassFactory, INotificationActivationCallback
{
    const string App = "YunAxis.DSH.DesktopNotify";
    const string ClassId = "{51CFF9F0-32D4-4A22-966D-E837ED2E9D41}";
    const string AppKey = @"Software\Classes\AppUserModelId\" + App;
    const string ClassKey = @"Software\Classes\CLSID\" + ClassId;
    const string Owner = "DesktopNotifyOwner";
    const string Marker = App + ":" + ClassId;
    static string state;
    static readonly object Gate = new object();
    static readonly Stopwatch Idle = new Stopwatch();
    static bool stopping;

    static void Require(bool ok) { if (!ok) throw new InvalidOperationException(); }

    static void CheckPath(string path, bool mustExist)
    {
        Require(Regex.IsMatch(path, @"\A[A-Za-z]:\\") && !path.Substring(2).Contains(":") &&
            Path.GetFullPath(path) == path && new DriveInfo(path.Substring(0, 3)).DriveType == DriveType.Fixed);
        for (string part = path; part != null; part = Path.GetDirectoryName(part))
        {
            try { Require((File.GetAttributes(part) & FileAttributes.ReparsePoint) == 0); }
            catch (FileNotFoundException) { if (mustExist) throw; }
            catch (DirectoryNotFoundException) { if (mustExist) throw; }
        }
    }

    static string ReadString(RegistryKey key, string name)
    {
        object value = key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
        Require(value is string && key.GetValueKind(name) == RegistryValueKind.String);
        return (string)value;
    }

    static bool Owned(string path)
    {
        using (var machine = Registry.LocalMachine.OpenSubKey(path)) Require(machine == null);
        using (var key = Registry.CurrentUser.OpenSubKey(path))
        {
            if (key == null) return false;
            Require(ReadString(key, Owner) == Marker &&
                String.Equals(ReadString(key, "StateDirectory"), state, StringComparison.OrdinalIgnoreCase));
            // Do not adopt or delete unrelated values or a nested external registration.
            if (path == AppKey)
            {
                Require(key.SubKeyCount == 0);
                foreach (var name in key.GetValueNames())
                    Require(name == Owner || name == "StateDirectory" || name == "DisplayName" ||
                        name == "IconUri" || name == "CustomActivator");
            }
            else
            {
                Require(key.ValueCount == 2 && key.SubKeyCount <= 1);
                if (key.SubKeyCount == 1)
                    using (var server = key.OpenSubKey("LocalServer32"))
                    {
                        Require(server != null && server.SubKeyCount == 0 && server.ValueCount <= 1);
                        if (server.ValueCount == 1)
                        {
                            string command = ReadString(server, "");
                            Require(command.StartsWith("\"", StringComparison.Ordinal) &&
                                command.EndsWith("\\desktop-activator.exe\" --serve \"" + state + "\"", StringComparison.OrdinalIgnoreCase));
                        }
                    }
            }
            return true;
        }
    }

    static RegistryKey Claim(string path)
    {
        if (Owned(path)) return Registry.CurrentUser.OpenSubKey(path, true);
        // REG_CREATED_NEW_KEY only: never adopt an existing unmarked key, even an empty one.
        SafeRegistryHandle handle;
        int disposition;
        Require(RegCreateKeyEx(new IntPtr(unchecked((int)0x80000001)), path, 0, null, 0, 0x2001f,
            IntPtr.Zero, out handle, out disposition) == 0);
        using (handle)
        {
            Require(disposition == 1);
            using (var key = RegistryKey.FromHandle(handle))
            {
                key.SetValue(Owner, Marker);
                key.SetValue("StateDirectory", state);
            }
        }
        Require(Owned(path));
        return Registry.CurrentUser.OpenSubKey(path, true);
    }

    static void Set(RegistryKey key, string name, string value)
    {
        if ((string)key.GetValue(name) != value || key.GetValueKind(name) != RegistryValueKind.String)
            key.SetValue(name, value, RegistryValueKind.String);
        Require((string)key.GetValue(name) == value && key.GetValueKind(name) == RegistryValueKind.String);
    }

    static void Configure(string icon)
    {
        using (var mutex = new Mutex(false, @"Local\" + App + ClassId))
        {
            try { Require(mutex.WaitOne(3000)); } catch (AbandonedMutexException) { }
            try
            {
                bool hasApp = Owned(AppKey), hasClass = Owned(ClassKey);
                if (icon == null)
                {
                    if (hasApp) Registry.CurrentUser.DeleteSubKey(AppKey);
                    if (hasClass)
                    {
                        Registry.CurrentUser.DeleteSubKey(ClassKey + @"\LocalServer32", false);
                        Registry.CurrentUser.DeleteSubKey(ClassKey);
                    }
                    Require(!Owned(AppKey) && !Owned(ClassKey));
                    return;
                }
                string exe = Assembly.GetExecutingAssembly().Location;
                CheckPath(exe, true);
                CheckPath(icon, true);
                Require(File.Exists(icon) && icon.EndsWith(".png", StringComparison.OrdinalIgnoreCase));
                string cmd = "\"" + exe + "\" --serve \"" + state + "\"";
                using (var key = Claim(ClassKey))
                using (var server = key.CreateSubKey("LocalServer32"))
                {
                    Set(server, "", cmd);
                }
                using (var key = Claim(AppKey))
                {
                    Set(key, "DisplayName", "DeepSeek Harness");
                    Set(key, "IconUri", icon);
                    Set(key, "CustomActivator", ClassId);
                }
                Require(Owned(AppKey) && Owned(ClassKey));
            }
            finally { mutex.ReleaseMutex(); }
        }
    }

    [MTAThread]
    static int Main(string[] args)
    {
        try
        {
            if (args.Length < 2 || args.Length > 3) return 1;
            state = args[1];
            Require(Path.GetFileName(state) == "desktop-clicks");
            CheckPath(state, args[0] != "--unregister");
            if (args[0] == "--unregister" && args.Length == 2) Configure(null);
            else if (!Directory.Exists(state)) return 1;
            else if (args[0] == "--register" && args.Length == 3) Configure(args[2]);
            else if (args[0] == "--serve" && (args.Length == 2 ||
                String.Equals(args[2], "-Embedding", StringComparison.OrdinalIgnoreCase) ||
                String.Equals(args[2], "/Embedding", StringComparison.OrdinalIgnoreCase))) Serve();
            else return 1;
            return 0;
        }
        catch { return 1; }
    }

    static void Serve()
    {
        Require(Owned(AppKey) && Owned(ClassKey));
        Marshal.ThrowExceptionForHR(CoInitializeEx(IntPtr.Zero, 0));
        try
        {
            Guid id = new Guid(ClassId);
            var factory = new DesktopActivator();
            uint cookie;
            Idle.Start();
            // CLSCTX_LOCAL_SERVER | REGCLS_MULTIPLEUSE: service a burst in one process.
            Marshal.ThrowExceptionForHR(CoRegisterClassObject(ref id, factory, 4, 1, out cookie));
            try
            {
                var life = Stopwatch.StartNew();
                for (;;)
                {
                    Thread.Sleep(100);
                    lock (Gate)
                    {
                        if (Idle.ElapsedMilliseconds < 5000 && life.ElapsedMilliseconds < 60000) continue;
                        stopping = true;
                        break;
                    }
                }
            }
            finally { CoRevokeClassObject(cookie); GC.KeepAlive(factory); }
        }
        finally { CoUninitialize(); }
    }

    public int CreateInstance(IntPtr outer, ref Guid iid, out IntPtr result)
    {
        result = IntPtr.Zero;
        if (outer != IntPtr.Zero) return unchecked((int)0x80040110);
        lock (Gate)
        {
            if (stopping) return unchecked((int)0x80040111);
            Idle.Restart();
            IntPtr unk = Marshal.GetIUnknownForObject(new DesktopActivator());
            try { return Marshal.QueryInterface(unk, ref iid, out result); }
            finally { Marshal.Release(unk); }
        }
    }
    public int LockServer(int locked) { return 0; }

    public void Activate(string app, string args, IntPtr input, uint count)
    {
        if (app != App || args == null || args.Length != 64 || !Regex.IsMatch(args, @"\A[0-9a-f]{64}\z")) return;
        lock (Gate)
        {
            if (stopping) return;
            try
            {
                Consume(args);
                Process.Start(new ProcessStartInfo("dsh://open") { UseShellExecute = true });
            }
            catch { /* Fail closed; never write callback or ticket data to logs. */ }
            finally { Idle.Restart(); }
        }
    }

    static void Consume(string id)
    {
        Require(Owned(AppKey) && Owned(ClassKey));
        CheckPath(state, true);
        string path = Path.Combine(state, id);
        string pending = path + ".pending";
        string claim = path + ".claim";
        // OPEN_REPARSE_POINT | OPEN_EXISTING, READ + DELETE + WRITE_ATTRIBUTES. Rename the
        // validated object itself, not a possibly swapped name. Reject hard links too.
        using (var handle = CreateFile(path + ".ticket", 0x80010100, 1, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero))
        {
            FileInfoNative info;
            Require(GetFileInformationByHandle(handle, out info));
            Require(info.links == 1 && (info.attributes & 0x410) == 0 && info.high == 0 && info.low > 0 && info.low <= 8192);
            TimeSpan age = DateTime.UtcNow - DateTime.FromFileTimeUtc(((long)info.writeHigh << 32) | info.writeLow);
            Require(age >= TimeSpan.FromSeconds(-30) && age <= TimeSpan.FromHours(72));
            using (var stream = new FileStream(handle, FileAccess.Read))
            using (var sha = SHA256.Create())
            {
                var bytes = new byte[info.low];
                Require(stream.Read(bytes, 0, bytes.Length) == bytes.Length);
                Require(Regex.IsMatch(Encoding.ASCII.GetString(bytes), @"\A[A-Za-z0-9._-]+\z"));
                Require(BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant() == id);
                Require(!File.Exists(pending));
                Rename(handle, claim);
                // Never refresh a replayable .ticket. Publish only after stamping
                // the claimed file, with no path reopen and no overwrite on either move.
                long clicked = DateTime.UtcNow.ToFileTimeUtc();
                Require(SetFileTime(handle, IntPtr.Zero, IntPtr.Zero, ref clicked));
                Rename(handle, pending);
            }
        }
    }

    static void Rename(SafeFileHandle file, string target)
    {
        // FILE_RENAME_INFO: zero flags (no replace), NULL root, DWORD byte length, UTF-16 name.
        byte[] name = Encoding.Unicode.GetBytes(target);
        int offset = 2 * IntPtr.Size;
        byte[] buffer = new byte[offset + 4 + name.Length + 4];
        BitConverter.GetBytes(name.Length).CopyTo(buffer, offset);
        name.CopyTo(buffer, offset + 4);
        Require(SetFileInformationByHandle(file, 3, buffer, buffer.Length));
    }

    [StructLayout(LayoutKind.Sequential)]
    struct FileInfoNative
    {
        public uint attributes, createLow, createHigh, accessLow, accessHigh, writeLow, writeHigh,
            volume, high, low, links, indexHigh, indexLow;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern SafeFileHandle CreateFile(string file, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")] static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoNative info);
    [DllImport("kernel32.dll")] static extern bool SetFileTime(SafeFileHandle file, IntPtr creation, IntPtr access, ref long write);
    [DllImport("kernel32.dll")] static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, byte[] buffer, int size);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)] static extern int RegCreateKeyEx(IntPtr root, string name, int reserved, string cls, int options, int access, IntPtr security, out SafeRegistryHandle key, out int disposition);
    [DllImport("ole32.dll")] static extern int CoInitializeEx(IntPtr reserved, uint mode);
    [DllImport("ole32.dll")] static extern void CoUninitialize();
    [DllImport("ole32.dll")] static extern int CoRegisterClassObject(ref Guid cls, [MarshalAs(UnmanagedType.Interface)] IClassFactory factory, uint context, uint flags, out uint cookie);
    [DllImport("ole32.dll")] static extern int CoRevokeClassObject(uint cookie);
}
