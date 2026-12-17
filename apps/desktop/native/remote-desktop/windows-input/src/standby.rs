use std::{
    cell::Cell,
    io::{self, BufRead, Read},
    mem,
    ptr::null_mut,
    sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Arc},
    thread,
    time::{Duration, Instant},
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::*,
        Globalization::GetUserDefaultUILanguage,
        Graphics::{
            Dwm::{DwmFlush, DwmGetWindowAttribute, DWMWA_CLOAKED},
            Gdi::*,
        },
        System::{LibraryLoader::GetModuleHandleW, Threading::CreateMutexW},
        UI::{HiDpi::*, WindowsAndMessaging::*},
    },
};

pub struct Owner(HANDLE);

impl Owner {
    pub fn acquire() -> Option<Self> {
        unsafe {
            let handle = CreateMutexW(null_mut(), 0, w!("Local\\Cindy.SessionPrivacy.1"));
            if handle.is_null() { return None; }
            let owner = Self(handle);
            (GetLastError() != ERROR_ALREADY_EXISTS).then_some(owner)
        }
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0); }
    }
}

#[derive(Default, Clone, Copy)]
struct ExitGesture {
    held: bool,
    armed: Option<Instant>,
}

impl ExitGesture {
    fn escape(&mut self, now: Instant, down: bool, injected: bool) -> bool {
        if injected { return false; }
        let fresh = down && !self.held;
        self.held = down;
        if !fresh { return false; }
        if self.armed.is_some_and(|at| now.duration_since(at) <= Duration::from_secs(3)) {
            return true;
        }
        self.armed = Some(now);
        false
    }
}

thread_local! {
    static BLOCKING: Cell<bool> = const { Cell::new(false) };
    static EXIT: Cell<ExitGesture> = Cell::new(ExitGesture::default());
    static STOP: Cell<bool> = const { Cell::new(false) };
}

unsafe extern "system" fn keyboard(code: i32, key: WPARAM, data: LPARAM) -> LRESULT {
    if code >= 0 && BLOCKING.get() {
        let event = &*(data as *const KBDLLHOOKSTRUCT);
        let injected = event.flags & LLKHF_INJECTED != 0;
        if event.vkCode == 0x1b {
            let mut gesture = EXIT.get();
            if gesture.escape(Instant::now(), matches!(key as u32, WM_KEYDOWN | WM_SYSKEYDOWN), injected) {
                STOP.set(true);
            }
            EXIT.set(gesture);
        }
        if !injected { return 1; }
    }
    CallNextHookEx(null_mut(), code, key, data)
}

unsafe extern "system" fn mouse(code: i32, key: WPARAM, data: LPARAM) -> LRESULT {
    if code >= 0 && BLOCKING.get() && (*(data as *const MSLLHOOKSTRUCT)).flags & LLMHF_INJECTED == 0 {
        return 1;
    }
    CallNextHookEx(null_mut(), code, key, data)
}

struct Hook(HHOOK);

impl Drop for Hook {
    fn drop(&mut self) {
        unsafe { UnhookWindowsHookEx(self.0); }
    }
}

unsafe fn hooks() -> Option<(Hook, Hook)> {
    let key = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), null_mut(), 0);
    if key.is_null() { return None; }
    let key = Hook(key);
    let pointer = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), null_mut(), 0);
    if pointer.is_null() { return None; }
    Some((key, Hook(pointer)))
}

unsafe extern "system" fn paint(hwnd: HWND, message: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    if message == WM_PAINT {
        let mut ps = mem::zeroed();
        let dc = BeginPaint(hwnd, &mut ps);
        let mut area = mem::zeroed();
        GetClientRect(hwnd, &mut area);
        let filled = FillRect(dc, &area, GetStockObject(BLACK_BRUSH));
        SetBkMode(dc, TRANSPARENT as i32);
        SetTextColor(dc, 0xeeeeee);
        let text = if GetUserDefaultUILanguage() & 0x3ff == 4 {
            w!("Cindy ?????    ???? Esc ????")
        } else {
            w!("Cindy remote control    Press Esc twice to disconnect")
        };
        let drawn = DrawTextW(dc, text, -1, &mut area, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        let painted = EndPaint(hwnd, &ps) != 0 && filled != 0 && drawn > 0;
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, painted as isize);
        return 0;
    }
    DefWindowProcW(hwnd, message, w, l)
}

type Bounds = (i32, i32, i32, i32);

unsafe extern "system" fn monitor(_: HMONITOR, _: HDC, rect: *mut RECT, data: LPARAM) -> BOOL {
    let list = &mut *(data as *mut Vec<Bounds>);
    if rect.is_null() || list.len() >= 32 { return 0; }
    let r = &*rect;
    if r.right <= r.left || r.bottom <= r.top { return 0; }
    list.push((r.left, r.top, r.right, r.bottom));
    1
}

unsafe fn displays() -> Option<Vec<Bounds>> {
    let mut list: Vec<Bounds> = Vec::new();
    let ok = EnumDisplayMonitors(null_mut(), null_mut(), Some(monitor), &mut list as *mut _ as LPARAM);
    if ok == 0 || list.is_empty() { return None; }
    list.sort_unstable();
    list.dedup();
    Some(list)
}

unsafe fn unobstructed(hwnd: HWND, bounds: RECT) -> bool {
    let mut above = hwnd;
    for _ in 0..256 {
        above = GetWindow(above, GW_HWNDPREV);
        if above.is_null() { return true; }
        if IsWindowVisible(above) == 0 || IsIconic(above) != 0 { continue; }
        let mut rect: RECT = mem::zeroed();
        if GetWindowRect(above, &mut rect) == 0 { return false; }
        let mut overlap = mem::zeroed();
        if IntersectRect(&mut overlap, &rect, &bounds) == 0 { continue; }
        let mut cloaked = 0u32;
        if DwmGetWindowAttribute(above, DWMWA_CLOAKED as u32,
            (&mut cloaked as *mut u32).cast(), 4) != 0 || cloaked == 0 {
            return false;
        }
    }
    false
}

struct Mask(HWND);

impl Drop for Mask {
    fn drop(&mut self) {
        unsafe { DestroyWindow(self.0); }
    }
}

impl Mask {
    unsafe fn create(bounds: Bounds) -> Option<Self> {
        let (x, y, right, bottom) = bounds;
        let hwnd = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TRANSPARENT,
            w!("CindyStandbyPrivacy"), w!(""), WS_POPUP, x, y, right - x, bottom - y,
            null_mut(), null_mut(), GetModuleHandleW(null_mut()), null_mut()
        );
        if hwnd.is_null() { return None; }
        let mask = Self(hwnd);
        if SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA) == 0 ||
            SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) == 0 ||
            !mask.valid(bounds, false) {
            return None;
        }
        Some(mask)
    }

    unsafe fn valid(&self, bounds: Bounds, shown: bool) -> bool {
        let mut affinity = WDA_NONE;
        let mut rect: RECT = mem::zeroed();
        let mut alpha = 0;
        let mut flags = 0;
        let mut cloaked = 0u32;
        let required = WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT;
        IsWindow(self.0) != 0 &&
            GetWindowLongW(self.0, GWL_EXSTYLE) as u32 & required == required &&
            GetWindowRect(self.0, &mut rect) != 0 &&
            (rect.left, rect.top, rect.right, rect.bottom) == bounds &&
            GetWindowDisplayAffinity(self.0, &mut affinity) != 0 &&
            affinity == WDA_EXCLUDEFROMCAPTURE &&
            GetLayeredWindowAttributes(self.0, null_mut(), &mut alpha, &mut flags) != 0 &&
            alpha == 255 && flags == LWA_ALPHA && unobstructed(self.0, rect) &&
            (!shown || (IsWindowVisible(self.0) != 0 && IsIconic(self.0) == 0 &&
                DwmGetWindowAttribute(self.0, DWMWA_CLOAKED as u32, (&mut cloaked as *mut u32).cast(), 4) == 0 &&
                cloaked == 0 && GetWindowLongPtrW(self.0, GWLP_USERDATA) == 1))
    }
}

fn usable() -> bool {
    crate::desktop::user_desktop_active() && crate::desktop::locked() == Some(false)
}

struct Signals {
    ping: AtomicBool,
    stop: AtomicBool,
    beat: AtomicU64,
}

fn supervise(start: Instant) -> Arc<Signals> {
    let signals = Arc::new(Signals {
        ping: AtomicBool::new(false), stop: AtomicBool::new(false), beat: AtomicU64::new(0)
    });
    let listener = signals.clone();
    thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            let mut line = Vec::new();
            if !matches!(input.by_ref().take(8).read_until(b'\n', &mut line), Ok(5)) ||
                line != b"ping\n" { break; }
            listener.ping.store(true, Ordering::Release);
        }
        listener.stop.store(true, Ordering::Release);
    });
    let watchdog = signals.clone();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(100));
        if start.elapsed().as_millis() as u64 > watchdog.beat.load(Ordering::Acquire) + 5000 {
            std::process::exit(2);
        }
    });
    signals
}

pub fn run(probe: bool) {
    if !usable() { return; }
    let Some(_owner) = Owner::acquire() else { return; };
    let start = Instant::now();
    let signals = supervise(start);
    unsafe {
        if SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2).is_null() { return; }
        let class = WNDCLASSW {
            lpfnWndProc: Some(paint),
            hInstance: GetModuleHandleW(null_mut()),
            lpszClassName: w!("CindyStandbyPrivacy"),
            hbrBackground: GetStockObject(BLACK_BRUSH),
            ..mem::zeroed()
        };
        if RegisterClassW(&class) == 0 { return; }
        let Some(layout) = displays() else { return; };
        let Some(masks) = layout.iter().map(|r| Mask::create(*r)).collect::<Option<Vec<_>>>() else { return; };
        let Some(_hooks) = hooks() else { return; };
        if probe {
            crate::write_line("privacy-capable-v1");
            return;
        }
        while !signals.ping.load(Ordering::Acquire) {
            if signals.stop.load(Ordering::Acquire) || start.elapsed() > Duration::from_secs(2) { return; }
            thread::sleep(Duration::from_millis(5));
        }
        BLOCKING.set(true);
        for mask in &masks {
            if SetWindowPos(mask.0, HWND_TOPMOST, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_NOACTIVATE) == 0 { return; }
            if UpdateWindow(mask.0) == 0 { return; }
        }
        if DwmFlush() != 0 { return; }
        let mut ready = false;
        let mut exiting = false;
        let mut check = Instant::now();
        let mut msg = mem::zeroed();
        loop {
            for _ in 0..64 {
                if PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) == 0 { break; }
                if msg.message == WM_QUIT || msg.message == WM_DISPLAYCHANGE { return; }
                DispatchMessageW(&msg);
            }
            if signals.stop.load(Ordering::Acquire) { return; }
            if !exiting && STOP.get() {
                exiting = true;
                if !crate::write_line("local-exit") { return; }
            }
            if Instant::now() >= check {
                if !usable() || displays().as_ref() != Some(&layout) ||
                    !masks.iter().zip(&layout).all(|(mask, bounds)| mask.valid(*bounds, true)) {
                    crate::write_line("mask-lost");
                    return;
                }
                check = Instant::now() + Duration::from_millis(200);
                if signals.ping.swap(false, Ordering::AcqRel) {
                    signals.beat.store(start.elapsed().as_millis() as u64, Ordering::Release);
                    if !crate::write_line(if ready { "alive" } else { "covered" }) { return; }
                    ready = true;
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_two_distinct_physical_presses_can_exit() {
        let now = Instant::now();
        let mut exit = ExitGesture::default();
        assert!(!exit.escape(now, true, true));
        assert!(!exit.escape(now, true, false));
        assert!(!exit.escape(now, true, false));
        assert!(!exit.escape(now, false, false));
        assert!(!exit.escape(now + Duration::from_secs(4), true, false));
        assert!(!exit.escape(now + Duration::from_secs(4), false, false));
        assert!(exit.escape(now + Duration::from_secs(5), true, false));
    }

    #[test]
    fn second_owner_is_refused_until_teardown() {
        let first = Owner::acquire().unwrap();
        assert!(Owner::acquire().is_none());
        drop(first);
        assert!(Owner::acquire().is_some());
    }
}
