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
            Dwm::{
                DwmFlush, DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_CLOAKED,
                DWMWA_EXCLUDED_FROM_PEEK, DWMWA_EXTENDED_FRAME_BOUNDS,
            },
            Gdi::*,
        },
        System::{
            LibraryLoader::GetModuleHandleW,
            RemoteDesktop::{ProcessIdToSessionId, WTSGetActiveConsoleSessionId},
            Threading::CreateMutexW,
        },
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
    static INVALID: Cell<bool> = const { Cell::new(false) };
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
    if matches!(message, WM_DISPLAYCHANGE | WM_DPICHANGED | WM_DESTROY) {
        INVALID.set(true);
    }
    if message == WM_PAINT {
        let mut ps = mem::zeroed();
        let dc = BeginPaint(hwnd, &mut ps);
        let mut area = mem::zeroed();
        let text = if GetUserDefaultUILanguage() & 0x3ff == 4 {
            w!("Cindy 远程控制    连按两次 Esc 断开连接")
        } else {
            w!("Cindy remote control    Press Esc twice to disconnect")
        };
        let drawn = !dc.is_null() &&
            GetClientRect(hwnd, &mut area) != 0 &&
            area.right > 0 && area.bottom > 0 &&
            FillRect(dc, &area, GetStockObject(BLACK_BRUSH)) != 0 &&
            SetBkMode(dc, TRANSPARENT as i32) != 0 &&
            SetTextColor(dc, 0xeeeeee) != CLR_INVALID &&
            DrawTextW(dc, text, -1, &mut area, DT_CENTER | DT_VCENTER | DT_SINGLELINE) > 0 &&
            GdiFlush() != 0;
        if EndPaint(hwnd, &ps) == 0 || !drawn {
            INVALID.set(true);
        } else if bounds(ps.rcPaint) == bounds(area) {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 1);
        }
        return 0;
    }
    DefWindowProcW(hwnd, message, w, l)
}

type Bounds = (i32, i32, i32, i32);

fn bounds(rect: RECT) -> Bounds {
    (rect.left, rect.top, rect.right, rect.bottom)
}

fn overlaps(a: Bounds, b: Bounds) -> bool {
    a.0 < b.2 && b.0 < a.2 && a.1 < b.3 && b.1 < a.3
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Display {
    id: usize,
    rect: Bounds,
}

fn valid_layout(layout: &[Display]) -> bool {
    (1..=32).contains(&layout.len()) && layout.iter().enumerate().all(|(index, display)| {
        let (x, y, right, bottom) = display.rect;
        display.id != 0 && right.checked_sub(x).is_some_and(|w| w > 0) &&
            bottom.checked_sub(y).is_some_and(|h| h > 0) &&
            layout[..index].iter().all(|other| {
                display.id != other.id && !overlaps(display.rect, other.rect)
            })
    })
}

unsafe extern "system" fn monitor(id: HMONITOR, _: HDC, rect: *mut RECT, data: LPARAM) -> BOOL {
    let list = &mut *(data as *mut Vec<Display>);
    let mut info: MONITORINFO = mem::zeroed();
    info.cbSize = mem::size_of::<MONITORINFO>() as u32;
    if rect.is_null() || list.len() >= 32 || GetMonitorInfoW(id, &mut info) == 0 ||
        bounds(info.rcMonitor) != bounds(*rect) { return 0; }
    list.push(Display { id: id as usize, rect: bounds(*rect) });
    1
}

unsafe fn displays() -> Option<Vec<Display>> {
    let mut list: Vec<Display> = Vec::new();
    let ok = EnumDisplayMonitors(null_mut(), null_mut(), Some(monitor), &mut list as *mut _ as LPARAM);
    if ok == 0 || GetSystemMetrics(SM_CMONITORS) != list.len() as i32 || !valid_layout(&list) { return None; }
    list.sort_unstable();
    Some(list)
}

unsafe fn cloaked(hwnd: HWND) -> Option<bool> {
    let mut value = 0u32;
    (DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED as u32,
        (&mut value as *mut u32).cast(), 4) == 0).then_some(value != 0)
}

unsafe fn unobstructed(hwnd: HWND, target: Bounds) -> bool {
    let mut above = GetTopWindow(null_mut());
    for _ in 0..256 {
        if above.is_null() { return false; }
        if above == hwnd { return true; }
        if IsWindowVisible(above) != 0 && IsIconic(above) == 0 {
            let mut rect = mem::zeroed();
            if GetWindowRect(above, &mut rect) == 0 ||
                (overlaps(bounds(rect), target) && cloaked(above) != Some(true)) {
                return false;
            }
        }
        above = GetWindow(above, GW_HWNDNEXT);
    }
    false
}

struct Mask(HWND);

impl Drop for Mask {
    fn drop(&mut self) {
        unsafe { DestroyWindow(self.0); }
    }
}

const REQUIRED_STYLE: u32 = WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE |
    WS_EX_LAYERED | WS_EX_TRANSPARENT;

#[derive(Clone, Copy)]
struct Coverage {
    style: u32,
    rect: Bounds,
    affinity: u32,
    alpha: u8,
    flags: u32,
    visible: bool,
    frame: Bounds,
    client: Bounds,
    region: Bounds,
    painted: bool,
    clear: bool,
}

impl Coverage {
    fn configured(&self, target: Bounds) -> bool {
        let (x, y, right, bottom) = target;
        self.style & REQUIRED_STYLE == REQUIRED_STYLE && self.rect == target &&
            self.affinity == WDA_EXCLUDEFROMCAPTURE && self.alpha == 255 && self.flags == LWA_ALPHA &&
            self.region == (0, 0, right - x, bottom - y) && self.clear
    }

    fn complete(&self, target: Bounds) -> bool {
        self.configured(target) && self.visible && self.frame == target &&
            self.client == target && self.painted
    }
}

impl Mask {
    unsafe fn create(target: Bounds) -> Option<Self> {
        let (x, y, right, bottom) = target;
        let hwnd = CreateWindowExW(
            REQUIRED_STYLE, w!("CindyStandbyPrivacy"), w!(""), WS_POPUP, x, y, right - x, bottom - y,
            null_mut(), null_mut(), GetModuleHandleW(null_mut()), null_mut()
        );
        if hwnd.is_null() { return None; }
        let mask = Self(hwnd);
        let region = CreateRectRgn(0, 0, right - x, bottom - y);
        if region.is_null() { return None; }
        if SetWindowRgn(hwnd, region, 0) == 0 {
            DeleteObject(region);
            return None;
        }
        let excluded: BOOL = 1;
        if DwmSetWindowAttribute(hwnd, DWMWA_EXCLUDED_FROM_PEEK as u32,
            (&excluded as *const BOOL).cast(), mem::size_of::<BOOL>() as u32) != 0 ||
            SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA) == 0 ||
            SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) == 0 ||
            !mask.valid(target, false) {
            return None;
        }
        Some(mask)
    }

    unsafe fn valid(&self, target: Bounds, shown: bool) -> bool {
        let hwnd = self.0;
        let mut affinity = WDA_NONE;
        let mut rect = mem::zeroed();
        let mut region = mem::zeroed();
        let mut alpha = 0;
        let mut flags = 0;
        let mut pid = 0;
        if GetWindowThreadProcessId(hwnd, &mut pid) == 0 || pid != std::process::id() ||
            GetWindowRect(hwnd, &mut rect) == 0 ||
            GetWindowRgnBox(hwnd, &mut region) != SIMPLEREGION ||
            GetWindowDisplayAffinity(hwnd, &mut affinity) == 0 ||
            GetLayeredWindowAttributes(hwnd, null_mut(), &mut alpha, &mut flags) == 0 {
            return false;
        }
        let mut frame: RECT = mem::zeroed();
        let mut client: RECT = mem::zeroed();
        let mut origin = POINT { x: 0, y: 0 };
        if shown && (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            (&mut frame as *mut RECT).cast(), mem::size_of::<RECT>() as u32) != 0 ||
            GetClientRect(hwnd, &mut client) == 0 ||
            ClientToScreen(hwnd, &mut origin) == 0 ||
            OffsetRect(&mut client, origin.x, origin.y) == 0) {
            return false;
        }
        let coverage = Coverage {
            style: GetWindowLongW(hwnd, GWL_EXSTYLE) as u32,
            rect: bounds(rect), affinity, alpha, flags, region: bounds(region),
            visible: shown && IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 &&
                cloaked(hwnd) == Some(false),
            frame: bounds(frame),
            client: bounds(client),
            painted: shown && GetWindowLongPtrW(hwnd, GWLP_USERDATA) == 1 &&
                GetUpdateRect(hwnd, null_mut(), 0) == 0,
            clear: unobstructed(hwnd, target),
        };
        if shown { coverage.complete(target) } else { coverage.configured(target) }
    }
}

fn complete_layout<T>(
    layout: &[Display], before: Option<&[Display]>, masks: &[T], valid: impl Fn(&T, Bounds) -> bool,
) -> bool {
    before == Some(layout) && masks.len() == layout.len() && !layout.is_empty() &&
        masks.iter().zip(layout).all(|(mask, display)| valid(mask, display.rect))
}

fn challenge(line: &[u8], next: u64) -> bool {
    line == format!("ping {next}\n").as_bytes()
}

fn receipt(sequence: u64, displays: usize) -> String {
    format!("covered-v2 {sequence} {displays}/{displays}")
}

fn console_matches(session: u32, console: u32) -> bool {
    console != u32::MAX && session == console
}

fn usable() -> bool {
    let mut session = u32::MAX;
    unsafe {
        if ProcessIdToSessionId(std::process::id(), &mut session) == 0 ||
            !console_matches(session, WTSGetActiveConsoleSessionId()) { return false; }
    }
    crate::desktop::user_desktop_active() && crate::desktop::locked() == Some(false)
}

struct Signals {
    ping: AtomicU64,
    stop: AtomicBool,
    beat: AtomicU64,
}

fn supervise(start: Instant) -> Arc<Signals> {
    let signals = Arc::new(Signals {
        ping: AtomicU64::new(0), stop: AtomicBool::new(false), beat: AtomicU64::new(0)
    });
    let listener = signals.clone();
    thread::spawn(move || {
        let mut input = io::stdin().lock();
        let mut next = 1;
        loop {
            let mut line = Vec::new();
            if input.by_ref().take(26).read_until(b'\n', &mut line).is_err() ||
                !challenge(&line, next) { break; }
            listener.ping.store(next, Ordering::Release);
            next += 1;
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

unsafe fn pump_messages() {
    let mut msg = mem::zeroed();
    for _ in 0..64 {
        if PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) == 0 { break; }
        if matches!(msg.message, WM_QUIT | WM_DISPLAYCHANGE) {
            INVALID.set(true);
            break;
        }
        DispatchMessageW(&msg);
    }
}

fn await_release(
    reason: &str, stop: &AtomicBool, deadline: Instant,
    notify: impl FnOnce(&str) -> bool, mut pump: impl FnMut(),
) {
    notify(reason);
    while !stop.load(Ordering::Acquire) && Instant::now() < deadline {
        pump();
        thread::sleep(Duration::from_millis(10));
    }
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
        let Some(masks) = layout.iter().map(|r| Mask::create(r.rect)).collect::<Option<Vec<_>>>() else { return; };
        let Some(_hooks) = hooks() else { return; };
        if probe {
            crate::write_line("privacy-capable-v3");
            return;
        }
        while signals.ping.load(Ordering::Acquire) == 0 {
            if signals.stop.load(Ordering::Acquire) || start.elapsed() > Duration::from_secs(2) { return; }
            thread::sleep(Duration::from_millis(5));
        }
        if signals.stop.load(Ordering::Acquire) { return; }
        BLOCKING.set(true);
        for mask in &masks {
            if SetWindowPos(mask.0, HWND_TOPMOST, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_NOACTIVATE) == 0 { return; }
            if InvalidateRect(mask.0, null_mut(), 0) == 0 || UpdateWindow(mask.0) == 0 { return; }
        }
        let mut confirmed = 0;
        let mut check = Instant::now();
        let reason = loop {
            pump_messages();
            if signals.stop.load(Ordering::Acquire) { return; }
            if STOP.get() { break "local-exit"; }
            if Instant::now() >= check || INVALID.get() {
                let sequence = signals.ping.load(Ordering::Acquire);
                if INVALID.get() || !usable() || DwmFlush() != 0 ||
                    !complete_layout(&layout, displays().as_deref(), &masks,
                        |mask, target| mask.valid(target, true)) ||
                    displays().as_ref() != Some(&layout) || !usable() || INVALID.get() {
                    break "mask-lost";
                }
                check = Instant::now() + Duration::from_millis(200);
                if STOP.get() || signals.stop.load(Ordering::Acquire) { continue; }
                if sequence != confirmed {
                    if sequence != confirmed + 1 || !crate::write_line(&receipt(sequence, layout.len())) {
                        break "mask-lost";
                    }
                    confirmed = sequence;
                    signals.beat.store(start.elapsed().as_millis() as u64, Ordering::Release);
                }
            }
            thread::sleep(Duration::from_millis(10));
        };
        await_release(reason, &signals.stop, Instant::now() + Duration::from_secs(5),
            crate::write_line, || pump_messages());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_requires_unique_nonoverlapping_displays_and_current_geometry() {
        let left = Display { id: 1, rect: (-100, 0, 0, 90) };
        let right = Display { id: 2, rect: (0, 0, 100, 90) };
        let layout = [left, right];
        assert!(valid_layout(&layout));
        assert!(!valid_layout(&[]));
        assert!(!valid_layout(&[left, left]));
        assert!(!valid_layout(&[left, Display { id: 1, ..right }]));
        assert!(!valid_layout(&[left, Display { rect: (-1, 0, 100, 90), ..right }]));
        assert!(!valid_layout(&[Display { rect: (0, 0, 100, 0), ..right }]));
        assert!(!valid_layout(&[Display { rect: (i32::MIN, 0, 1, 90), ..right }]));
        assert!(overlaps((-1, 89, 1, 100), right.rect));
        assert!(!overlaps(left.rect, right.rect));
        let masks = [left.rect, right.rect];
        let valid = |mask: &Bounds, target| *mask == target;
        assert!(complete_layout(&layout, Some(&layout), &masks, valid));
        assert!(!complete_layout(&layout, None, &masks, valid));
        assert!(!complete_layout(&layout, Some(&layout), &masks[..1], valid));
        assert!(!complete_layout(&layout, Some(&layout), &[left.rect, left.rect], valid));
        let changed = [left, Display { id: 3, ..right }];
        assert!(!complete_layout(&layout, Some(&changed), &masks, valid));
        let resized = [left, Display { rect: (0, 0, 99, 90), ..right }];
        assert!(!complete_layout(&layout, Some(&resized), &masks, valid));
    }

    #[test]
    fn any_unverified_mask_property_invalidates_coverage() {
        let target = (-100, 0, 0, 90);
        let gap = (-100, 0, -1, 90);
        let good = Coverage {
            style: REQUIRED_STYLE, rect: target, affinity: WDA_EXCLUDEFROMCAPTURE,
            alpha: 255, flags: LWA_ALPHA, visible: true, frame: target, client: target,
            region: (0, 0, 100, 90), painted: true, clear: true,
        };
        assert!(good.complete(target));
        for invalid in [
            Coverage { style: REQUIRED_STYLE & !WS_EX_TOPMOST, ..good },
            Coverage { rect: gap, ..good },
            Coverage { affinity: WDA_MONITOR, ..good },
            Coverage { alpha: 254, ..good },
            Coverage { flags: LWA_ALPHA | LWA_COLORKEY, ..good },
            Coverage { visible: false, ..good },
            Coverage { frame: gap, ..good },
            Coverage { client: gap, ..good },
            Coverage { region: (0, 0, 100, 89), ..good },
            Coverage { painted: false, ..good },
            Coverage { clear: false, ..good },
        ] {
            assert!(!invalid.complete(target));
        }
    }

    #[test]
    fn coverage_requires_the_session_attached_to_the_physical_console() {
        assert!(console_matches(3, 3));
        assert!(!console_matches(3, 4));
        assert!(!console_matches(3, u32::MAX));
        assert!(!console_matches(u32::MAX, u32::MAX));
    }

    #[test]
    fn cover_exit_notifies_once_then_dispatches_until_host_release() {
        for reason in ["local-exit", "mask-lost"] {
            let stop = AtomicBool::new(false);
            let notified = Cell::new(false);
            let mut pumps = 0;
            await_release(reason, &stop, Instant::now() + Duration::from_secs(5), |line| {
                assert_eq!(line, reason);
                assert!(!notified.replace(true));
                true
            }, || {
                assert!(notified.get());
                pumps += 1;
                if pumps == 2 { stop.store(true, Ordering::Release); }
            });
            assert_eq!(pumps, 2);
        }
    }

    #[test]
    fn cover_exit_is_bounded_even_if_the_host_stops_reading() {
        let stop = AtomicBool::new(false);
        let mut notified = false;
        await_release("mask-lost", &stop, Instant::now(), |_| {
            notified = true;
            false
        }, || panic!("past the release deadline"));
        assert!(notified);
    }

    #[test]
    fn replies_require_fresh_challenges() {
        assert!(challenge(b"ping 1\n", 1));
        assert!(!challenge(b"ping 1\n", 2));
        assert!(!challenge(b"ping 3\n", 2));
        assert!(!challenge(b"ping\n", 1));
        assert!(!challenge(b"ping 1", 1));
        assert_eq!(receipt(1, 2), "covered-v2 1 2/2");
    }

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
