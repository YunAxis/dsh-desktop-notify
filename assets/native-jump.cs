// SPDX-License-Identifier: GPL-3.0-or-later
// Loaded by Windows PowerShell 5.1. Keep UI Automation off the WinRT event
// thread and the pipe reader so a slow provider cannot block cancellation.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public sealed class DdnJump
{
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr w);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr w);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr w, int mode);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out int pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int GetClassName(IntPtr w, StringBuilder name, int max);
    delegate bool Visit(IntPtr w, IntPtr param);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr param);
    struct Input { public uint size, time; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Input info);

    [DllImport("kernel32.dll")] static extern bool ProcessIdToSessionId(int pid, out int session);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder path, ref int size);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static readonly int Session = Process.GetCurrentProcess().SessionId;
    static readonly object Scanner = new object();
    static readonly object State = new object();
    static readonly HashSet<string> Warmed = new HashSet<string>();
    static volatile DdnJump current;
    const int DeadlineMs = 3500;
    readonly string id;
    readonly bool firefox;
    readonly Stopwatch clock = new Stopwatch();
    int consumed;
    bool permit;
    IntPtr initial;
    Input input;
    string prefix;

    DdnJump(string id, string browser)
    {
        this.id = id;
        firefox = browser == "firefox";
    }

    public static Delegate Bind(Type type, string id, string browser)
    {
        return Delegate.CreateDelegate(type, new DdnJump(id, browser), typeof(DdnJump).GetMethod("Click"));
    }

    // Ignore all OS-supplied arguments. The live event object identifies the
    // notification. No bearer URL or session identifier enters this component.
    public void Click(object sender, object args)
    {
        if (Interlocked.Exchange(ref consumed, 1) != 0) return;
        clock.Start();
        initial = GetForegroundWindow();
        input.size = 8;
        if (!GetLastInputInfo(ref input)) return;
        lock (State) {
            current = this;
            Monitor.PulseAll(State);
            Console.WriteLine("click " + id);
        }
    }

    public static void Permit(string id)
    {
        lock (State) {
            var job = current;
            if (job == null || job.id != id || job.prefix == null) return;
            job.permit = true;
            Monitor.PulseAll(State);
        }
    }

    public static void Cancel(string id)
    {
        lock (State) {
            if (current == null || current.id != id) return;
            current = null;
            Monitor.PulseAll(State);
        }
    }

    // Do not poll for the host's reply or hold State across a UIA call.
    bool AwaitPermit()
    {
        lock (State) {
            while (current == this && !permit) {
                long left = DeadlineMs - clock.ElapsedMilliseconds;
                if (left <= 0 || !Monitor.Wait(State, (int)left)) return false;
            }
            return current == this && permit;
        }
    }

    bool Active()
    {
        if (current != this || clock.ElapsedMilliseconds >= DeadlineMs) return false;
        var last = new Input { size = 8 };
        return GetLastInputInfo(ref last) && (last.time == input.time || GetForegroundWindow() == initial);
    }

    static void Scan(Action task)
    {
        ThreadPool.QueueUserWorkItem(delegate {
            lock (Scanner) {
                try { task(); } catch { /* UIA providers can disappear mid-call. */ }
            }
        });
    }

    // Start the accessibility provider on display, once per family. Never
    // select anything in this pass, and never inspect the page content tree.
    public static bool Prepare(string browser)
    {
        var probe = new DdnJump("", browser);
        var windows = probe.Windows();
        if (windows.Count == 0) return false;
        if (Warmed.Add(browser)) {
            Scan(delegate {
                foreach (var w in windows) {
                    if (current != null) break;
                    if (probe.Owns(w, 0)) probe.Strip(w);
                }
            });
        }
        return true;
    }

    public static void Find(string id, string marker)
    {
        var job = current;
        if (job == null || job.id != id || job.prefix != null) {
            Console.WriteLine("reject " + id);
            return;
        }
        job.prefix = "[DDN-" + marker + "]";
        Scan(delegate {
            bool success = false;
            try { success = job.Activate(); }
            finally {
                Cancel(id);
                Console.WriteLine((success ? "focused " : "reject ") + id);
            }
        });
    }

    // Class names alone can be imitated. Limit the experiment to normal
    // machine installations in this interactive session.
    bool Owns(IntPtr w, int pid)
    {
        if (w == IntPtr.Zero || !IsWindowVisible(w)) return false;
        var name = new StringBuilder(128);
        GetClassName(w, name, name.Capacity);
        if (name.ToString() != (firefox ? "MozillaWindowClass" : "Chrome_WidgetWin_1")) return false;
        int owner;
        int session;
        if (GetWindowThreadProcessId(w, out owner) == 0 || owner <= 0 || (pid != 0 && owner != pid)
            || !ProcessIdToSessionId(owner, out session) || session != Session) return false;
        // Recheck the executable for every operation without enumerating
        // browser modules or requesting access to the browser's memory.
        const int QueryLimitedInformation = 0x1000;
        IntPtr process = OpenProcess(QueryLimitedInformation, false, owner);
        if (process == IntPtr.Zero) return false;
        try {
            int size = 512;
            var image = new StringBuilder(size);
            if (!QueryFullProcessImageName(process, 0, image, ref size)) return false;
            string path = image.ToString();
            string suffix = firefox ? @"Mozilla Firefox\firefox.exe" : @"Google\Chrome\Application\chrome.exe";
            foreach (var folder in new[] { Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86 }) {
                string root = Environment.GetFolderPath(folder);
                if (root.Length != 0 && path.Equals(Path.Combine(root, suffix), StringComparison.OrdinalIgnoreCase))
                    return true;
            }
        } finally { CloseHandle(process); }
        return false;
    }

    List<IntPtr> Windows()
    {
        var list = new List<IntPtr>();
        if (!EnumWindows(delegate(IntPtr w, IntPtr unused) {
            if (Owns(w, 0)) list.Add(w);
            return true;
        }, IntPtr.Zero)) throw new InvalidOperationException();
        return list;
    }

    static AutomationElement Child(AutomationElement root, AutomationProperty prop, string value)
    {
        return root.FindFirst(TreeScope.Children, new PropertyCondition(prop, value));
    }

    AutomationElement Strip(IntPtr w)
    {
        var bar = AutomationElement.FromHandle(w);
        if (firefox) {
            bar = Child(bar, AutomationElement.AutomationIdProperty, "TabsToolbar");
            if (bar == null || bar.Current.ControlType != ControlType.ToolBar) return null;
            bar = Child(bar, AutomationElement.AutomationIdProperty, "tabbrowser-tabs");
        } else {
            // Only the root can already be the required node. Each later
            // FindFirst has already checked the previous (distinct) class.
            if (bar.Current.ClassName != "BrowserRootView")
                bar = Child(bar, AutomationElement.ClassNameProperty, "BrowserRootView");
            if (bar == null) return null;
            foreach (string name in new[] { "NonClientView", "BrowserFrameViewWin",
                    "BrowserView", "HorizontalTabStripRegionViewOld", "TabStrip", "TabContainer" }) {
                bar = Child(bar, AutomationElement.ClassNameProperty, name);
                if (bar == null) return null;
            }
        }
        return bar != null && bar.Current.ControlType == ControlType.Tab ? bar : null;
    }

    sealed class Match
    {
        public IntPtr window;
        public AutomationElement tab;
        public int pid;
    }

    string TabClass { get { return firefox ? "tabbrowser-tab" : "Tab"; } }

    bool Marked(string name)
    {
        return name == prefix || name.StartsWith(prefix + " ", StringComparison.Ordinal);
    }

    Match Locate(CacheRequest cache, Condition role)
    {
        Match match = null;
        foreach (var w in Windows()) {
            if (!Active()) return null;
            var bar = Strip(w);
            if (bar == null) continue;
            // Get the tab metadata in one provider round trip per window.
            using (cache.Activate()) {
                foreach (AutomationElement tab in bar.FindAll(TreeScope.Children, role)) {
                    if (tab.Cached.ClassName != TabClass || !Marked(tab.Cached.Name)) continue;
                    if (match != null) throw new InvalidOperationException();
                    match = new Match { window = w, tab = tab, pid = tab.Cached.ProcessId };
                }
            }
        }
        return match;
    }

    bool Valid(Match match)
    {
        return match.pid > 0 && Owns(match.window, match.pid) && match.tab.Current.ClassName == TabClass
            && Marked(match.tab.Current.Name) && Active();
    }

    bool Activate()
    {
        Match first = null;
        var cache = new CacheRequest();
        cache.Add(AutomationElement.NameProperty);
        cache.Add(AutomationElement.ClassNameProperty);
        cache.Add(AutomationElement.ProcessIdProperty);
        var role = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem);
        int retry = 10;
        while (Active() && clock.ElapsedMilliseconds < 2600) {
            first = Locate(cache, role);
            if (first != null) break;
            if (!Active()) return false;
            Thread.Sleep(retry);
            retry = Math.Min(80, retry * 2);
        }
        if (first == null || !Valid(first)) return false;
        Console.WriteLine("found " + id);
        // Check again after the host has revalidated the original SSE binding.
        if (!AwaitPermit() || !Active()) return false;
        var match = Locate(cache, role);
        if (match == null || match.window != first.window || match.pid != first.pid
            || !Automation.Compare(match.tab, first.tab)) return false;
        var selection = (SelectionItemPattern)match.tab.GetCurrentPattern(SelectionItemPattern.Pattern);
        if (!selection.Current.IsSelected) {
            if (!Valid(match)) return false;
            selection.Select();
            for (int i = 0; !selection.Current.IsSelected; i++) {
                if (i >= 30 || !Active()) return false;
                Thread.Sleep(10);
            }
        }
        if (!Valid(match)) return false;
        var w = match.window;
        if (IsIconic(w)) {
            ShowWindowAsync(w, 9); // SW_RESTORE
            // Check the selected tab again while restoration is in flight.
            // If the browser already reached foreground, no extra sleep or
            // second request is necessary.
            bool foreground = GetForegroundWindow() == w;
            if (!selection.Current.IsSelected || !Valid(match)) return false;
            if (foreground && GetForegroundWindow() == w && !IsIconic(w)) return true;
            long until = clock.ElapsedMilliseconds + 400;
            while (IsIconic(w)) {
                if (!Active() || clock.ElapsedMilliseconds >= until) return false;
                Thread.Sleep(5);
            }
        }
        // Restore may have given the window foreground already. Revalidate
        // before a separate foreground request and always before confirmation.
        if (GetForegroundWindow() != w) {
            if (!selection.Current.IsSelected || !Valid(match)) return false;
            SetForegroundWindow(w);
        }
        for (int i = 0; i < 25 && Active() && GetForegroundWindow() != w; i++) Thread.Sleep(10);
        if (!Active() || IsIconic(w) || GetForegroundWindow() != w) return false;
        // Revalidate across the provider round trip instead of a fixed delay.
        return selection.Current.IsSelected && Valid(match) && !IsIconic(w) && GetForegroundWindow() == w;
    }
}
