"""Read-only Windows display / dedicated process audit. No window is shown or moved."""
import argparse
import ctypes as C
from ctypes import wintypes as W
import json
import time

u=C.WinDLL('user32',use_last_error=True)
k=C.WinDLL('kernel32',use_last_error=True)
BOOL, HANDLE = W.BOOL, W.HANDLE
MONCALL=C.WINFUNCTYPE(BOOL,HANDLE,HANDLE,C.POINTER(W.RECT),W.LPARAM)
WINCALL=C.WINFUNCTYPE(BOOL,HANDLE,W.LPARAM)
def sig(d,name,result,args):
    fn=getattr(d,name)
    fn.restype=result
    fn.argtypes=args
    return fn

class Monitor(C.Structure):
    _fields_=[('cbSize',W.DWORD),('bounds',W.RECT),('work',W.RECT),('flags',W.DWORD),('device',W.WCHAR*32)]
sig(u,'SetProcessDpiAwarenessContext',BOOL,[HANDLE])(HANDLE(-4))
getMonitor=sig(u,'GetMonitorInfoW',BOOL,[HANDLE,C.POINTER(Monitor)])
getDpi=sig(C.WinDLL('shcore'),'GetDpiForMonitor',W.LONG,[HANDLE,C.c_int,C.POINTER(W.UINT),C.POINTER(W.UINT)])
enumMon=sig(u,'EnumDisplayMonitors',BOOL,[HANDLE,C.POINTER(W.RECT),MONCALL,W.LPARAM])
enumWin=sig(u,'EnumWindows',BOOL,[WINCALL,W.LPARAM])
owner=sig(u,'GetWindowThreadProcessId',W.DWORD,[HANDLE,C.POINTER(W.DWORD)])
visible=sig(u,'IsWindowVisible',BOOL,[HANDLE])
rect=sig(u,'GetWindowRect',BOOL,[HANDLE,C.POINTER(W.RECT)])
style=sig(u,'GetWindowLongW',W.LONG,[HANDLE,C.c_int])
fore=sig(u,'GetForegroundWindow',HANDLE,[])
openProc=sig(k,'OpenProcess',HANDLE,[W.DWORD,BOOL,W.DWORD])
procTimes=sig(k,'GetProcessTimes',BOOL,[HANDLE]+[C.POINTER(W.FILETIME)]*4)
procPath=sig(k,'QueryFullProcessImageNameW',BOOL,[HANDLE,W.DWORD,W.LPWSTR,C.POINTER(W.DWORD)])
closeProc=sig(k,'CloseHandle',BOOL,[HANDLE])
waitProc=sig(k,'WaitForSingleObject',W.DWORD,[HANDLE,W.DWORD])

def coordinates(r):
    return [r.left,r.top,r.right,r.bottom]

def displays():
    found=[]
    @MONCALL
    def each(h,_,unused,unused2):
        m=Monitor(); m.cbSize=C.sizeof(m)
        if not getMonitor(h,C.byref(m)):
            return False
        dx,dy=W.UINT(),W.UINT()
        if getDpi(h,0,C.byref(dx),C.byref(dy))!=0 or not dx.value or not dy.value:
            return False
        found.append(dict(device=m.device,primary=bool(m.flags&1),bounds=coordinates(m.bounds),
            work=coordinates(m.work),dpi=[dx.value,dy.value]))
        return True
    if not enumMon(None,None,each,0):
        raise C.WinError(C.get_last_error())
    return found

def snapshot(pid,work):
    results=[]
    @WINCALL
    def each(h,_):
        p=W.DWORD()
        owner(h,C.byref(p))
        if p.value!=pid or not visible(h): return True
        b=W.RECT()
        if not rect(h,C.byref(b)): return False
        r=coordinates(b)
        contained=work[0]<=r[0]<r[2]<=work[2] and work[1]<=r[1]<r[3]<=work[3]
        results.append(dict(hwnd=hex(h),rect=r,insideLeftWork=contained,noActivateStyle=bool(style(h,-20)&0x08000000),foreground=fore()==h))
        return True
    if not enumWin(each,0): raise C.WinError(C.get_last_error())
    return results

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument('--once',action='store_true'); ap.add_argument('--pid',type=int); ap.add_argument('--exe');ap.add_argument('--birth-filetime',type=int)
    ap.add_argument('--seconds',default=1,type=int); args=ap.parse_args()
    monitors=displays()
    left=[m for m in monitors if m['device']==r'\\.\DISPLAY1' and not m['primary']]
    primary=[m for m in monitors if m['device']==r'\\.\DISPLAY2' and m['primary']]
    if len(monitors)!=2 or len(left)!=1 or len(primary)!=1 or left[0]['bounds'][2]>primary[0]['bounds'][0]:
        raise SystemExit('Expected DISPLAY1 wholly left of primary DISPLAY2')
    if not any([args.pid,args.exe,args.birth_filetime]):
        print(json.dumps(dict(monitors=monitors),ensure_ascii=False)); return
    if not all([args.pid,args.exe,args.birth_filetime]) or not 1<=args.seconds<=3600:
        raise SystemExit('Expected process identity and a bounded observation period')
    import os
    h=openProc(0x100000|0x1000,False,args.pid)
    if not h: raise C.WinError(C.get_last_error())
    try:
        dates=[W.FILETIME() for i in range(4)]; size=W.DWORD(32768); text=C.create_unicode_buffer(size.value)
        if not procTimes(h,*[C.byref(t) for t in dates]) or not procPath(h,0,text,C.byref(size)):
            raise C.WinError(C.get_last_error())
        birth=(dates[0].dwHighDateTime<<32)|dates[0].dwLowDateTime
        if birth!=args.birth_filetime or os.path.normcase(text.value)!=os.path.normcase(os.path.abspath(args.exe)):
            raise SystemExit('Dedicated process generation mismatch')
        if args.once:
            current=snapshot(args.pid,left[0]['work'])
            print(json.dumps(dict(pid=args.pid,filetime=str(birth),device=left[0],windows=current)))
            if not current or any(not w['insideLeftWork'] or not w['noActivateStyle'] or w['foreground'] for w in current):
                raise SystemExit(1)
            return
        deadline=time.monotonic()+args.seconds; previous=None; observed=0; failures=0
        while time.monotonic()<deadline:
            if waitProc(h,0)!=258: break
            current=snapshot(args.pid,left[0]['work'])
            if waitProc(h,0)!=258: break
            observed+=bool(current)
            failures+=sum(not w['insideLeftWork'] or not w['noActivateStyle'] or w['foreground'] for w in current)
            if current!=previous:
                print(json.dumps(dict(monotonic=time.monotonic(),windows=current)),flush=True);previous=current
            time.sleep(.1)
        print(json.dumps(dict(process=args.pid,observedSamples=observed,violations=failures,scope='periodic-samples-of-owned-process')))
        if not observed or failures: raise SystemExit(1)
    finally:closeProc(h)
if __name__=='__main__':main()
