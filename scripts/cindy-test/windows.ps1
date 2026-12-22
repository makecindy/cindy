$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class TestWindow {
    delegate bool EnumCallback(IntPtr hwnd, IntPtr state);
    [DllImport("user32")] static extern bool EnumWindows(EnumCallback callback, IntPtr state);
    [DllImport("user32")] static extern bool EnumChildWindows(IntPtr hwnd, EnumCallback callback, IntPtr state);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder title, int size);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32")] static extern bool GetClientRect(IntPtr hwnd, out Rectangle rect);
    [DllImport("user32")] static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
    [DllImport("user32")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32")] static extern int GetDlgCtrlID(IntPtr hwnd);
    [DllImport("user32")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int count);
    [DllImport("user32")] static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr id, IntPtr control, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] static extern IntPtr ChildWindowFromPointEx(IntPtr parent, Point point, uint flags);
    [DllImport("user32")] static extern int MapWindowPoints(IntPtr from, IntPtr to, ref Point point, int count);
    [DllImport("kernel32")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32")] static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [DllImport("kernel32")] static extern uint GetCurrentProcessId();
    [DllImport("kernel32", CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref int length);
    [DllImport("advapi32")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32")] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr info, int length, out int size);
    [DllImport("advapi32")] static extern bool IsValidSid(IntPtr sid);
    [DllImport("advapi32")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
    [DllImport("advapi32")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
    static IntPtr target;
    static string identity;
    static Rectangle bounds;
    static bool observed;
    static bool guardOnly;
    static System.Threading.Thread guardThread;
    static volatile bool stopWatch;
    static volatile bool focusChanged;
    static IntPtr initialFocus;

    public static void WatchFocus() {
        if (!guardOnly || guardThread != null) throw new Exception("WINDOW_PROTOCOL_ERROR");
        initialFocus = GetForegroundWindow();
        if (initialFocus == IntPtr.Zero || Check() != (initialFocus == target))
            throw new Exception("WINDOW_FOCUS_CHANGED");
        stopWatch = focusChanged = false;
        guardThread = new System.Threading.Thread(() => {
            while (!stopWatch) {
                if (GetForegroundWindow() != initialFocus) {
                    focusChanged = true;
                    return;
                }
                System.Threading.Thread.Sleep(2);
            }
        });
        guardThread.IsBackground = true;
        guardThread.Start();
    }

    public static void ConfirmFocus() {
        if (guardThread == null) throw new Exception("WINDOW_PROTOCOL_ERROR");
        stopWatch = true;
        if (!guardThread.Join(500)) throw new Exception("WINDOW_FOCUS_CHANGED");
        guardThread = null;
        if (focusChanged || GetForegroundWindow() != initialFocus) throw new Exception("WINDOW_FOCUS_CHANGED");
        Check();
    }

    static int Integrity(IntPtr process) {
        IntPtr token;
        if (!OpenProcessToken(process, 8, out token)) throw new Exception("WINDOW_DRIVER_IDENTITY");
        try {
            int size;
            GetTokenInformation(token, 25, IntPtr.Zero, 0, out size);
            if (size < IntPtr.Size || size > 4096) throw new Exception("WINDOW_DRIVER_IDENTITY");
            var buffer = Marshal.AllocHGlobal(size);
            try {
                if (!GetTokenInformation(token, 25, buffer, size, out size)) throw new Exception("WINDOW_DRIVER_IDENTITY");
                var sid = Marshal.ReadIntPtr(buffer);
                if (!IsValidSid(sid) || Marshal.ReadByte(GetSidSubAuthorityCount(sid)) != 1)
                    throw new Exception("WINDOW_DRIVER_IDENTITY");
                return Marshal.ReadInt32(GetSidSubAuthority(sid, 0));
            } finally { Marshal.FreeHGlobal(buffer); }
        } finally { CloseHandle(token); }
    }

    public static string VerifyDriver(uint pid) {
        if (!guardOnly || pid == 0) throw new Exception("WINDOW_DRIVER_IDENTITY");
        Check();
        uint targetPid, localSession, targetSession, driverSession;
        if (GetWindowThreadProcessId(target, out targetPid) == 0 || targetPid == pid ||
            !ProcessIdToSessionId(GetCurrentProcessId(), out localSession) ||
            !ProcessIdToSessionId(targetPid, out targetSession) ||
            !ProcessIdToSessionId(pid, out driverSession) ||
            targetSession != driverSession || driverSession != localSession)
            throw new Exception("WINDOW_DRIVER_IDENTITY");
        var driver = OpenProcess(0x1000, false, pid);
        var game = OpenProcess(0x1000, false, targetPid);
        try {
            int length = 32768;
            var name = new StringBuilder(length);
            if (driver == IntPtr.Zero || game == IntPtr.Zero ||
                !QueryFullProcessImageName(driver, 0, name, ref length) ||
                !String.Equals(Path.GetFileName(name.ToString()), "cua-driver.exe", StringComparison.OrdinalIgnoreCase))
                throw new Exception("WINDOW_DRIVER_IDENTITY");
            int driverLevel = Integrity(driver), targetLevel = Integrity(game);
            Check();
            if (targetLevel > driverLevel) throw new Exception("WINDOW_DRIVER_PERMISSION");
            return targetLevel + " " + driverLevel;
        } finally {
            if (driver != IntPtr.Zero) CloseHandle(driver);
            if (game != IntPtr.Zero) CloseHandle(game);
        }
    }

    static string Id(IntPtr hwnd) {
        uint pid;
        uint thread = GetWindowThreadProcessId(hwnd, out pid);
        if (thread == 0 || !IsWindowVisible(hwnd) || IsIconic(hwnd) || !IsWindowEnabled(hwnd)) return null;
        return hwnd.ToInt64() + "-" + pid + "-" + thread;
    }

    public static List<object> List() {
        var windows = new List<object>();
        EnumWindows((hwnd, state) => {
            var id = Id(hwnd);
            var title = new StringBuilder(512);
            if (id != null && GetWindowText(hwnd, title, title.Capacity) > 0)
                windows.Add(new { id, title = title.ToString() });
            return true;
        }, IntPtr.Zero);
        return windows;
    }

    public static bool Check() {
        Rectangle current;
        if (target == IntPtr.Zero || Id(target) != identity || GetAncestor(target, 2) != target)
            throw new Exception("WINDOW_LOST");
        var foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero) throw new Exception("WINDOW_FOCUS_CHANGED");
        if (foreground == target ? !guardOnly : GetAncestor(foreground, 3) == target)
            throw new Exception("WINDOW_FOREGROUND");
        if (!GetClientRect(target, out current) || current != bounds) throw new Exception("WINDOW_RESIZED");
        return foreground == target;
    }

    public static void Bind(string id, bool cua) {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        guardOnly = cua;
        target = new IntPtr(long.Parse(id.Split('-')[0]));
        identity = id;
        if (!GetClientRect(target, out bounds) || bounds.Width < 1 || bounds.Height < 1 ||
            (long)bounds.Width * bounds.Height > 16777216) throw new Exception("WINDOW_INVALID_SIZE");
        Check();
    }

    public static string Capture() {
        if (guardOnly) throw new Exception("WINDOW_READ_ONLY");
        Check();
        using (var image = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppRgb))
        using (var output = new MemoryStream()) {
            using (var g = Graphics.FromImage(image)) {
                var dc = g.GetHdc();
                try {
                    uint flags = MonitorFromWindow(target, 0) == IntPtr.Zero ? 1u : 3u;
                    if (!PrintWindow(target, dc, flags)) throw new Exception("WINDOW_CAPTURE_FAILED");
                } finally { g.ReleaseHdc(dc); }
            }
            Check();
            image.Save(output, ImageFormat.Png);
            observed = true;
            return Convert.ToBase64String(output.GetBuffer(), 0, (int)output.Length);
        }
    }

    static bool IsNativeButton(IntPtr recipient) {
        if (recipient == target || Id(recipient) == null || GetAncestor(recipient, 2) != target) return false;
        uint rootPid, childPid;
        if (GetWindowThreadProcessId(target, out rootPid) == 0 ||
            GetWindowThreadProcessId(recipient, out childPid) == 0 || rootPid != childPid) return false;
        var name = new StringBuilder(256);
        if (GetClassName(recipient, name, name.Capacity) == 0) return false;
        var type = name.ToString();
        return (type.Equals("Button", StringComparison.OrdinalIgnoreCase) ||
            type.StartsWith("WindowsForms10.BUTTON.", StringComparison.OrdinalIgnoreCase)) &&
            (GetWindowLong(recipient, -16) & 15) <= 1;
    }

    public static int NativeButtonCount() {
        Check();
        int count = 0;
        EnumChildWindows(target, (child, state) => {
            if (IsNativeButton(child)) count++;
            return true;
        }, IntPtr.Zero);
        Check();
        return count;
    }

    public static void Click(int x, int y) {
        if (guardOnly) throw new Exception("WINDOW_READ_ONLY");
        Check();
        if (!observed || !bounds.Contains(x,y)) throw new Exception("WINDOW_INVALID_POINT");
        observed = false;
        var recipient = target;
        var point = new Point(x,y);
        for (int depth = 0; depth < 32; depth++) {
            var child = ChildWindowFromPointEx(recipient, point, 1);
            if (child == recipient) break;
            uint rootPid, childPid;
            GetWindowThreadProcessId(target, out rootPid);
            if (GetWindowThreadProcessId(child, out childPid) == 0 || rootPid != childPid)
                throw new Exception("WINDOW_CHILD_CHANGED");
            MapWindowPoints(recipient, child, ref point, 1);
            recipient = child;
        }
        if (!IsNativeButton(recipient)) throw new Exception("WINDOW_UNSUPPORTED_CONTROL");
        var parent = GetAncestor(recipient, 1);
        var controlId = new IntPtr(GetDlgCtrlID(recipient) & 65535);
        if (parent == IntPtr.Zero || Id(parent) == null || GetAncestor(parent, 2) != target)
            throw new Exception("WINDOW_CHILD_CHANGED");
        Check();
        IntPtr result;
        if (SendMessageTimeout(parent, 0x111, controlId, recipient, 2, 1000, out result) == IntPtr.Zero)
            throw new Exception("WINDOW_CLICK_FAILED");
    }
}
'@
while ($null -ne ($command = [Console]::ReadLine())) {
    try {
        $fields = $command.Split(' ')
        switch ($fields[0]) {
            'list' { [Console]::WriteLine((ConvertTo-Json -Compress -InputObject ([TestWindow]::List().ToArray()))) }
            'bind' { [TestWindow]::Bind($fields[1], $false); [Console]::WriteLine('OK') }
            'guard' { [TestWindow]::Bind($fields[1], $true); [Console]::WriteLine('OK') }
            'verify' { [Console]::WriteLine([TestWindow]::VerifyDriver([uint32]$fields[1])) }
            'watch' { [TestWindow]::WatchFocus(); [Console]::WriteLine('OK') }
            'confirm' { [TestWindow]::ConfirmFocus(); [Console]::WriteLine('OK') }
            'buttons' { [Console]::WriteLine([TestWindow]::NativeButtonCount()) }
            'check' {
                if ([TestWindow]::Check()) { [Console]::WriteLine('FRONT') }
                else { [Console]::WriteLine('OK') }
            }
            'capture' { [Console]::WriteLine([TestWindow]::Capture()) }
            'click' { [TestWindow]::Click($fields[1], $fields[2]); [Console]::WriteLine('OK') }
            default { throw 'WINDOW_PROTOCOL_ERROR' }
        }
    } catch {
        $code = $_.Exception.GetBaseException().Message
        if ($code -notmatch '^WINDOW_[A-Z_]+$') { $code = 'WINDOW_BRIDGE_ERROR' }
        [Console]::WriteLine("ERR $code")
        break
    }
}
