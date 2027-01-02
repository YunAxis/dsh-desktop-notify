# SPDX-License-Identifier: GPL-3.0-or-later
# Only the Desktop host supplies the Electron parent PID. No URL or window
# title crosses this interface. 0 = confirmed, 2 = absent, 3 = unavailable,
# 4 = restored but foreground could not be confirmed.
param(
  [Parameter(Mandatory = $true)][uint32]$ParentPid,
  [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class DdnRaiseWindow {
    private delegate bool EnumProc(IntPtr h, IntPtr data);
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Placement {
        public uint length, flags, showCmd;
        public int minX, minY, maxX, maxY;
        public Rect normal;
    }

    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc proc, IntPtr data);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr h, StringBuilder name, int length);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr h, uint relation);
    [DllImport("user32.dll")] private static extern int GetWindowLongW(IntPtr h, int index);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr h, out Rect rect);
    [DllImport("user32.dll")] private static extern bool GetWindowPlacement(IntPtr h, ref Placement placement);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr h, int command);
    [DllImport("user32.dll")] private static extern IntPtr GetLastActivePopup(IntPtr h);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] private static extern IntPtr SendMessageTimeoutW(IntPtr h, uint message,
        IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);

    private static bool Owned(IntPtr h, uint pid) {
        uint actual;
        return h != IntPtr.Zero && GetWindowThreadProcessId(h, out actual) != 0 && actual == pid;
    }
    private static bool Shown(IntPtr h, uint pid) {
        return Owned(h, pid) && IsWindowVisible(h) && !IsIconic(h);
    }
    private static long Area(Rect r) {
        return Math.Max(0L, (long)r.right - r.left) * Math.Max(0L, (long)r.bottom - r.top);
    }
    private static IntPtr MainWindow(uint pid) {
        IntPtr best = IntPtr.Zero;
        long largest = 0;
        var name = new StringBuilder(128);
        EnumWindows(delegate(IntPtr h, IntPtr ignored) {
            // Exclude owned dialogs, tooltips, and non-activating Chromium helpers.
            if (!Owned(h, pid) || GetWindow(h, 4) != IntPtr.Zero ||
                (GetWindowLongW(h, -20) & (0x80 | 0x08000000)) != 0) return true;
            if (GetClassName(h, name, name.Capacity) == 0 || name.ToString() != "Chrome_WidgetWin_1")
                return true;
            // A minimized window's current rectangle may be a tiny icon.
            var placement = new Placement();
            placement.length = (uint)Marshal.SizeOf(typeof(Placement));
            long area = GetWindowPlacement(h, ref placement) ? Area(placement.normal) : 0;
            Rect rect;
            if (area == 0 && GetWindowRect(h, out rect)) area = Area(rect);
            if (area > largest) { best = h; largest = area; }
            return true;
        }, IntPtr.Zero);
        return best;
    }
    private static IntPtr Target(IntPtr main, uint pid) {
        if (IsWindowEnabled(main)) return main;
        // Respect a modal dialog. Never enable a window disabled by its owner.
        IntPtr popup = GetLastActivePopup(main);
        if (!Shown(popup, pid) || !IsWindowEnabled(popup)) return IntPtr.Zero;
        // GA_ROOTOWNER may return an owned overlapped window itself. Follow
        // explicit GW_OWNER links, including nested dialogs, within this PID.
        IntPtr owner = popup;
        for (int depth = 0; depth < 16; ++depth) {
            owner = GetWindow(owner, 4);
            if (!Owned(owner, pid)) break;
            if (owner == main) return popup;
        }
        return IntPtr.Zero;
    }
    private static bool Foreground(IntPtr main, uint pid) {
        if (!Shown(main, pid)) return false;
        IntPtr target = Target(main, pid);
        return Shown(target, pid) && target == GetForegroundWindow();
    }

    public static int Run(uint pid, bool verifyOnly) {
        IntPtr main = MainWindow(pid);
        if (!Owned(main, pid)) return 2;
        if (Foreground(main, pid)) return 0;
        if (!verifyOnly) {
            // SW_RESTORE is only for an iconic window. SW_SHOW retains maximization.
            if (IsIconic(main)) ShowWindow(main, 9);
            else if (!IsWindowVisible(main)) ShowWindow(main, 5);
            if (Foreground(main, pid)) return 0;
            if (!Shown(main, pid)) return 3;
            IntPtr target = Target(main, pid);
            if (!Shown(target, pid)) return 3;
            if (SetForegroundWindow(target)) {
                // Cross-thread activation is asynchronous. A bounded WM_NULL
                // synchronizes with the receiving queue without polling it.
                UIntPtr ignored;
                SendMessageTimeoutW(target, 0, IntPtr.Zero, IntPtr.Zero, 0x23, 300, out ignored);
            }
        }
        if (Foreground(main, pid)) return 0;
        return Shown(main, pid) ? 4 : 3;
    }
}
'@

exit [DdnRaiseWindow]::Run($ParentPid, [bool]$VerifyOnly)
