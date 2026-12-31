// SPDX-License-Identifier: GPL-3.0-or-later
// Test-only COM client. The fixture registers a new CLSID for every run.
using System;
using System.Runtime.InteropServices;

[ComImport, Guid("53E31837-6600-4A81-9395-75CFFE746F94"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ICallback {
    void Activate([MarshalAs(UnmanagedType.LPWStr)] string app, [MarshalAs(UnmanagedType.LPWStr)] string args, IntPtr data, uint count);
}

class Probe {
    [DllImport("ole32.dll", PreserveSig=false)]
    static extern void CoCreateInstance(ref Guid id, IntPtr outer, uint context, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out ICallback result);

    static int Main(string[] a) {
        try {
            var id = new Guid(a[0]);
            var iid = typeof(ICallback).GUID;
            ICallback cb;
            CoCreateInstance(ref id, IntPtr.Zero, 4, ref iid, out cb);
            try {
                for (int i = 1; i < a.Length; i += 2) cb.Activate(a[i], a[i+1], IntPtr.Zero, 0);
            } finally { Marshal.FinalReleaseComObject(cb); }
            return 0;
        } catch (Exception ex) { Console.Error.WriteLine(ex); return 1; }
    }
}
