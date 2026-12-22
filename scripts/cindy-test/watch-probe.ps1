param([long]$WindowId, [int]$ProcessId, [int]$ThreadId, [int]$X=-1, [int]$Y=-1, [int]$Width, [int]$Height)
$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 10 }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class WatchProbe {
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern bool PostMessage(IntPtr h,uint message,IntPtr key,IntPtr flags);
    [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] static extern bool GetClientRect(IntPtr h, out Rect r);
    [StructLayout(LayoutKind.Sequential)] struct Rect {public int l,t,w,h;}
    public static int Run(IntPtr h,uint pid,uint thread,int x,int y,int width,int height) {
        uint actual;
        var name = new StringBuilder(128);
        var focus = GetForegroundWindow();
        if (focus == IntPtr.Zero || focus == h || !IsWindowVisible(h) || IsIconic(h)) return 11;
        if (GetWindowThreadProcessId(h,out actual)!=thread || actual!=pid ||
            GetClassName(h,name,128)==0 || name.ToString()!="UnityWndClass") return 12;
        bool mouse=x!=-1 || y!=-1;
        IntPtr point=IntPtr.Zero;
        if(mouse){
            Rect r;
            SetThreadDpiAwarenessContext(new IntPtr(-4));
            if(!GetClientRect(h,out r)||r.w!=width||r.h!=height||x<0||y<0||x>=width||y>=height||x>32767||y>32767)return 16;
            point=new IntPtr((y<<16)|x);
            if(!PostMessage(h,512,IntPtr.Zero,point))return 13;
            System.Threading.Thread.Sleep(60);
            if(GetForegroundWindow()!=focus || GetWindowThreadProcessId(h,out actual)!=thread || actual!=pid)return 15;
        }
        if (!PostMessage(h,mouse?513u:256u,(IntPtr)(mouse?1:9),mouse?point:(IntPtr)0x000F0001)) return 13;
        bool released = false;
        try { System.Threading.Thread.Sleep(90); }
        finally {
            if (GetWindowThreadProcessId(h,out actual)==thread && actual==pid)
                released=PostMessage(h,mouse?514u:257u,(IntPtr)(mouse?0:9),mouse?point:new IntPtr(unchecked((int)0xC00F0001)));
        }
        if (!released) return 14;
        return GetForegroundWindow()==focus ? 0 : 15;
    }
}
'@
$game = Get-Process -Id $ProcessId
if ($game.ProcessName -ne 'xdt' -or $game.MainWindowHandle.ToInt64() -ne $WindowId -or
    $game.MainWindowTitle -ne (-join [char[]](0x5fc3,0x52a8,0x5c0f,0x9547))) { exit 12 }
exit [WatchProbe]::Run([IntPtr]::new($WindowId),$ProcessId,$ThreadId,$X,$Y,$Width,$Height)
