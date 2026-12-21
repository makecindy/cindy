use std::{
    cell::{Cell, RefCell},
    collections::HashSet,
    io::{self, BufRead, Read, Write},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::*, System::Threading::GetCurrentThreadId, System::Shutdown::LockWorkStation, UI::WindowsAndMessaging::*,
};

#[derive(Default)]
struct Gate {
    away: bool,
    phase: u8,
    swallowed: HashSet<u32>,
}
impl Gate {
    fn consume(
        &mut self,
        physical: bool,
        press: Option<u32>,
        down: bool,
        scroll: bool,
    ) -> (bool, bool) {
        if !physical {
            return (self.phase == 2 || (self.away && self.phase != 0), false);
        }
        if self.away {
            let notify = self.phase == 0 && (scroll || (down && press != Some(0x14)));
            if notify { self.phase = 1; }
            return (true, notify);
        }
        if scroll {
            let notify = self.phase == 0;
            if notify {
                self.phase = 1;
            }
            return (true, notify);
        }
        if let Some(press) = press {
            if self.swallowed.contains(&press) {
                if !down {
                    self.swallowed.remove(&press);
                }
                return (true, false);
            }
        }
        if self.phase == 0 && down {
            self.phase = 1;
            if let Some(press) = press {
                self.swallowed.insert(press);
            }
            return (true, true);
        }
        if self.phase == 1 {
            if down {
                if let Some(press) = press {
                    self.swallowed.insert(press);
                }
            }
            return (true, false);
        }
        (false, false)
    }
}
const COMMAND: u32 = WM_APP + 1;
fn status(word: &str) {
    let _ = writeln!(io::stdout(), "{word}");
    let _ = io::stdout().flush();
}
thread_local! { static GATE: RefCell<Gate> = RefCell::new(Gate::default()); }
thread_local! { static POINTER_AT: Cell<Option<Instant>> = const { Cell::new(None) }; }
fn pointer_moved() {
    let now = Instant::now();
    let due = POINTER_AT.with(|last| {
        let due = last.get().is_none_or(|at| now.duration_since(at) >= Duration::from_secs(2));
        if due { last.set(Some(now)); }
        due
    });
    if due { status("pointer"); }
}
fn consume(physical: bool, press: Option<u32>, down: bool, scroll: bool) -> bool {
    let (consume, notify) =
        GATE.with(|gate| gate.borrow_mut().consume(physical, press, down, scroll));
    if notify {
        if GATE.with(|gate| gate.borrow().away) {
            status("reason input");
            unsafe { PostThreadMessageW(GetCurrentThreadId(), COMMAND, 3, 0); }
        } else { status("local-input"); }
    }
    consume
}
unsafe extern "system" fn keyboard(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 {
        let event = &*(l as *const KBDLLHOOKSTRUCT);
        let down = w as u32 == WM_KEYDOWN || w as u32 == WM_SYSKEYDOWN;
        if consume(
            event.flags & LLKHF_INJECTED == 0,
            Some(event.vkCode),
            down,
            false,
        ) {
            return 1;
        }
    }
    CallNextHookEx(std::ptr::null_mut(), code, w, l)
}
unsafe extern "system" fn mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 {
        let event = &*(l as *const MSLLHOOKSTRUCT);
        let (press, down) = match w as u32 {
            WM_LBUTTONDOWN => (Some(0x10000), true),
            WM_LBUTTONUP => (Some(0x10000), false),
            WM_RBUTTONDOWN => (Some(0x10001), true),
            WM_RBUTTONUP => (Some(0x10001), false),
            WM_MBUTTONDOWN => (Some(0x10002), true),
            WM_MBUTTONUP => (Some(0x10002), false),
            WM_XBUTTONDOWN => (Some(0x10003 + (event.mouseData >> 16)), true),
            WM_XBUTTONUP => (Some(0x10003 + (event.mouseData >> 16)), false),
            _ => (None, false),
        };
        if w as u32 == WM_MOUSEMOVE && event.flags & LLMHF_INJECTED == 0 {
            pointer_moved();
        }
        if consume(
            event.flags & LLMHF_INJECTED == 0,
            press,
            down,
            matches!(w as u32, WM_MOUSEWHEEL | WM_MOUSEHWHEEL),
        ) {
            return 1;
        }
    }
    CallNextHookEx(std::ptr::null_mut(), code, w, l)
}
mod coverage {
    use std::{mem, ptr::null_mut};
    use windows_sys::Win32::{
        Foundation::*,
        Graphics::{
            Dwm::{DwmFlush, DwmGetWindowAttribute, DWMWA_CLOAKED},
            Gdi::{ClientToScreen, EnumDisplayMonitors, IntersectRect, HDC, HMONITOR},
        },
        UI::WindowsAndMessaging::*,
    };

    type Bounds = (i32, i32, i32, i32);
    const LIMIT: usize = 32;

    pub struct Masks {
        pid: u32,
        handles: Vec<usize>,
    }

    unsafe extern "system" fn collect(_: HMONITOR, _: HDC, rect: *mut RECT, data: LPARAM) -> BOOL {
        let list = &mut *(data as *mut Vec<Bounds>);
        if rect.is_null() || list.len() >= LIMIT { return 0; }
        let r = &*rect;
        if r.right <= r.left || r.bottom <= r.top { return 0; }
        list.push((r.left, r.top, r.right, r.bottom));
        1
    }

    unsafe fn displays() -> Option<Vec<Bounds>> {
        let mut list: Vec<Bounds> = Vec::new();
        if EnumDisplayMonitors(null_mut(), null_mut(), Some(collect), &mut list as *mut _ as LPARAM) == 0 {
            return None;
        }
        list.sort_unstable();
        list.dedup();
        Some(list)
    }

    unsafe fn cloaked(hwnd: HWND) -> Option<bool> {
        let mut value = 0u32;
        (DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED as u32, (&mut value as *mut u32).cast(), 4) == 0)
            .then_some(value != 0)
    }

    unsafe fn unobstructed(hwnd: HWND, bounds: &RECT) -> bool {
        let mut above = hwnd;
        for _ in 0..256 {
            above = GetWindow(above, GW_HWNDPREV);
            if above.is_null() { return true; }
            if IsWindowVisible(above) == 0 || IsIconic(above) != 0 { continue; }
            let mut rect = mem::zeroed();
            if GetWindowRect(above, &mut rect) == 0 { return false; }
            let mut overlap = mem::zeroed();
            if IntersectRect(&mut overlap, bounds, &rect) != 0 && cloaked(above) != Some(true) {
                return false;
            }
        }
        false
    }

    unsafe fn inspect(hwnd: HWND, pid: u32) -> Option<Bounds> {
        let mut owner = 0;
        let mut affinity = WDA_NONE;
        let mut rect: RECT = mem::zeroed();
        if GetWindowThreadProcessId(hwnd, &mut owner) == 0 || owner != pid ||
            GetAncestor(hwnd, GA_ROOT) != hwnd || IsWindowVisible(hwnd) == 0 ||
            IsIconic(hwnd) != 0 || cloaked(hwnd) != Some(false) ||
            GetWindowDisplayAffinity(hwnd, &mut affinity) == 0 || affinity != WDA_EXCLUDEFROMCAPTURE ||
            GetWindowRect(hwnd, &mut rect) == 0 {
            return None;
        }
        let mut client: RECT = mem::zeroed();
        let mut origin: POINT = mem::zeroed();
        if GetClientRect(hwnd, &mut client) == 0 || ClientToScreen(hwnd, &mut origin) == 0 ||
            origin.x != rect.left || origin.y != rect.top ||
            origin.x.checked_add(client.right) != Some(rect.right) ||
            origin.y.checked_add(client.bottom) != Some(rect.bottom) {
            return None;
        }
        let style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if style & WS_EX_TOPMOST == 0 { return None; }
        if style & WS_EX_LAYERED != 0 {
            let mut alpha = 0;
            let mut flags = 0;
            if GetLayeredWindowAttributes(hwnd, null_mut(), &mut alpha, &mut flags) == 0 ||
                flags != LWA_ALPHA || alpha != 255 {
                return None;
            }
        }
        if !unobstructed(hwnd, &rect) || IsWindow(hwnd) == 0 ||
            GetWindowThreadProcessId(hwnd, &mut owner) == 0 || owner != pid {
            return None;
        }
        Some((rect.left, rect.top, rect.right, rect.bottom))
    }

    impl Masks {
        pub fn parse(line: &[u8]) -> Option<Self> {
            let line = std::str::from_utf8(line).ok()?.strip_suffix('\n')?.strip_prefix("cover ")?;
            let (owner, ids) = line.split_once(' ')?;
            let pid = owner.parse::<u32>().ok()?;
            if pid == 0 { return None; }
            let mut handles = Vec::new();
            for field in ids.split(',') {
                let id = field.parse::<usize>().ok()?;
                if id == 0 || handles.contains(&id) || handles.len() == LIMIT { return None; }
                handles.push(id);
            }
            Some(Self { pid, handles })
        }

        fn matches(&self, mut screens: Vec<Bounds>, mut read: impl FnMut(usize, u32) -> Option<Bounds>) -> bool {
            if screens.is_empty() || screens.len() != self.handles.len() { return false; }
            for id in &self.handles {
                let Some(rect) = read(*id, self.pid) else { return false; };
                let Some(index) = screens.iter().position(|r| *r == rect) else { return false; };
                screens.swap_remove(index);
            }
            screens.is_empty()
        }

        pub fn valid(&self, initial: bool) -> bool {
            let usable = || crate::desktop::user_desktop_active() && crate::desktop::locked() == Some(false);
            unsafe {
                if !usable() || (initial && DwmFlush() != 0) { return false; }
                let Some(screens) = displays() else { return false; };
                self.matches(screens.clone(), |id, pid| inspect(id as HWND, pid)) &&
                    displays().as_ref() == Some(&screens) && usable()
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn requires_distinct_windows_covering_every_physical_monitor() {
            let left = (-1920, -80, 0, 1000);
            let right = (0, 0, 2560, 1440);
            let screens = vec![right, left];
            let masks = Masks::parse(b"cover 19 7,8\n").unwrap();
            let read = |id, pid| (pid == 19).then_some(if id == 7 { left } else { right });
            assert!(masks.matches(screens.clone(), read));
            assert!(!masks.matches(vec![right], read));
            assert!(!masks.matches(screens.clone(), |_, _| Some(left)));
            assert!(!masks.matches(screens.clone(), |_, _| None));
            assert!(!masks.matches(vec![(-1919, -80, 0, 1000), right], read));
            assert!(!Masks::parse(b"cover 20 7,8\n").unwrap().matches(screens, read));
        }

        #[test]
        fn rejects_invalid_or_partial_coverage_commands() {
            for line in ["cover 0 1\n", "cover 1 \n", "cover 1 0\n", "cover 1 1,1\n", "cover 1 2", "cover 1 1,\n"] {
                assert!(Masks::parse(line.as_bytes()).is_none());
            }
        }
    }
}

pub fn run(away: bool) {
    if !away {
        use windows_sys::Win32::UI::HiDpi::*;
        if unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) } == 0 {
            return;
        }
    }
    let Some(_owner) = crate::standby::Owner::acquire() else { return; };
    if away && (!crate::desktop::user_desktop_active() || crate::desktop::locked() != Some(false)) {
        std::process::exit(2);
    }
    GATE.with(|gate| gate.borrow_mut().away = away);
    unsafe {
        let mut message: MSG = std::mem::zeroed();
        PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, PM_NOREMOVE);
        let thread = GetCurrentThreadId();
        let keyboard_hook =
            SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), std::ptr::null_mut(), 0);
        let mouse_hook = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), std::ptr::null_mut(), 0);
        if keyboard_hook.is_null() || mouse_hook.is_null() {
            std::process::exit(2);
        }
        let (send_masks, receive_masks) = std::sync::mpsc::sync_channel(1);
        let mut masks: Option<coverage::Masks> = None;
        std::thread::spawn(move || {
            let mut stdin = io::stdin().lock();
            loop {
                let mut bytes = Vec::new();
                match stdin.by_ref().take(if away { 17 } else { 768 }).read_until(b'\n', &mut bytes) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let command = match bytes.as_slice() {
                            b"ping\n" => 0,
                            b"confirm\n" if !away => 1,
                            b"resume\n" if !away => 2,
                            b"lock\n" if away => 3,
                            b"release\n" if away => 4,
                            line if !away => {
                                let Some(masks) = coverage::Masks::parse(line) else { break; };
                                if send_masks.try_send(masks).is_err() { break; }
                                5
                            }
                            _ => break,
                        };
                        if PostThreadMessageW(thread, COMMAND, command, 0) == 0 {
                            break;
                        }
                    }
                }
            }
            PostThreadMessageW(thread, if away { COMMAND } else { WM_QUIT }, 3, 0);
        });
        if SetTimer(std::ptr::null_mut(), 1, if away { 100 } else { 200 }, None) == 0 {
            std::process::exit(2);
        }
        let mut last_seen = Instant::now();
        let mut previous_window = std::ptr::null_mut();
        status(if away { "away-ready" } else { "ready" });
        let mut locking: Option<Instant> = None;
        let mut lock_failed = false;
        while GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
            if message.message == COMMAND {
                last_seen = Instant::now();
                match message.wParam {
                    5 if !away => {
                        let Ok(next) = receive_masks.try_recv() else { break; };
                        if masks.is_some() || !next.valid(true) { break; }
                        masks = Some(next);
                        status("covered");
                    }
                    0 if masks.is_some() => {
                        if !masks.as_ref().is_some_and(|value| value.valid(false)) { break; }
                        status("guarded");
                    }
                    3 if away => {
                        if locking.is_none() || lock_failed {
                            lock_failed = false;
                            GATE.with(|gate| gate.borrow_mut().phase = 1);
                            LockWorkStation();
                            locking = Some(Instant::now());
                        }
                    }
                    4 if away => { status("released"); break; }
                    1 => {
                        previous_window = GetForegroundWindow();
                        GATE.with(|gate| gate.borrow_mut().phase = 2);
                        status("confirmed");
                    }
                    2 => {
                        if !previous_window.is_null() {
                            SetForegroundWindow(previous_window);
                        }
                        GATE.with(|gate| gate.borrow_mut().phase = 0);
                        status("ready");
                    }
                    _ => (),
                }
                io::stdout().flush().ok();
            } else if message.message == WM_TIMER {
                if masks.as_ref().is_some_and(|value| !value.valid(false)) { break; }
                if away && crate::desktop::locked() == Some(true) {
                    status("locked");
                    break;
                }
                if !lock_failed && locking.is_some_and(|at| at.elapsed() > Duration::from_secs(3)) {
                    lock_failed = true;
                    status("lock-failed");
                }
                if away && !crate::desktop::user_desktop_active() && locking.is_none() {
                    status("reason desktop");
                    GATE.with(|gate| gate.borrow_mut().phase = 1);
                    LockWorkStation();
                    locking = Some(Instant::now());
                }
                if last_seen.elapsed() > Duration::from_secs(5) {
                    if !away { break; }
                    if locking.is_none() {
                        status("reason heartbeat");
                        GATE.with(|gate| gate.borrow_mut().phase = 1);
                        LockWorkStation();
                        locking = Some(Instant::now());
                    }
                }
            }
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        UnhookWindowsHookEx(keyboard_hook);
        UnhookWindowsHookEx(mouse_hook);
    }
}

#[cfg(test)]
mod tests {
    use super::Gate;
    #[test]
    fn injected_input_passes_until_dialog_and_held_local_key_cannot_confirm() {
        let mut gate = Gate::default();
        assert_eq!(gate.consume(false, Some(13), true, false), (false, false));
        assert_eq!(gate.consume(true, Some(13), true, false), (true, true));
        assert_eq!(gate.consume(false, Some(13), false, false), (false, false));
        gate.phase = 2;
        assert_eq!(gate.consume(false, Some(13), true, false), (true, false));
        assert_eq!(gate.consume(true, Some(13), true, false), (true, false));
        assert_eq!(gate.consume(true, Some(13), false, false), (true, false));
        assert_eq!(gate.consume(true, Some(13), true, false), (false, false));
        gate.phase = 0;
        assert_eq!(gate.consume(false, Some(13), true, false), (false, false));
    }
}

#[cfg(test)]
mod wheel_tests {
    use super::Gate;
    #[test]
    fn physical_wheel_triggers_once_and_never_reaches_the_covered_application() {
        let mut gate = Gate::default();
        assert_eq!(gate.consume(false, None, false, true), (false, false));
        assert_eq!(gate.consume(true, None, false, true), (true, true));
        assert_eq!(gate.consume(true, None, false, true), (true, false));
        assert_eq!(gate.consume(false, None, false, true), (false, false));
        gate.phase = 2;
        assert_eq!(gate.consume(true, None, false, true), (true, false));
        assert_eq!(gate.consume(false, None, false, true), (true, false));
        gate.phase = 0;
        assert_eq!(gate.consume(true, None, false, true), (true, true));
        assert!(gate.swallowed.is_empty());
    }
}

#[cfg(test)]
mod away_tests {
    use super::Gate;
    #[test]
    fn away_cover_separates_physical_presence_from_injection() {
        let mut gate = Gate { away: true, ..Gate::default() };
        assert_eq!(gate.consume(false, Some(13), true, false), (false, false));
        assert_eq!(gate.consume(true, None, false, false), (true, false));
        assert_eq!(gate.consume(true, Some(13), false, false), (true, false));
        assert_eq!(gate.consume(true, Some(0x14), true, false), (true, false));
        assert_eq!(gate.consume(true, Some(0x10000), true, false), (true, true));
        assert_eq!(gate.consume(true, Some(0x10000), true, false), (true, false));
        assert_eq!(gate.consume(false, Some(13), true, false), (true, false));
    }
}
