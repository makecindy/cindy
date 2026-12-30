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

    const SHADOW_EXSTYLE: u32 = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW;
    const MAX_TRAVERSAL_ATTEMPTS: usize = 4;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum WindowClass {
        Dialog,
        Tooltip,
        Shadow,
        Other,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct WindowMeta {
        hwnd: usize,
        pid: u32,
        root: usize,
        owner: usize,
        root_owner: usize,
        is_child: bool,
        ex_style: u32,
        class: WindowClass,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum AboveWindow {
        Ignored,
        Disappeared,
        Obstructed,
        Overlay {
            overlaps: bool,
            meta: WindowMeta,
            owner_meta: Option<WindowMeta>,
            owner_alive: bool,
        },
    }

    fn eq_ascii_ignore_case(units: &[u16], ascii: &[u8]) -> bool {
        units.len() == ascii.len() && units.iter().zip(ascii).all(|(&u, &b)| {
            u <= 0x7f && (u as u8).eq_ignore_ascii_case(&b)
        })
    }

    fn classify_class_name(units: &[u16]) -> WindowClass {
        if eq_ascii_ignore_case(units, b"#32770") {
            WindowClass::Dialog
        } else if eq_ascii_ignore_case(units, b"tooltips_class32") {
            WindowClass::Tooltip
        } else if eq_ascii_ignore_case(units, b"SysShadow") {
            WindowClass::Shadow
        } else {
            WindowClass::Other
        }
    }

    unsafe fn read_window_meta(hwnd: HWND) -> Option<WindowMeta> {
        let mut pid = 0;
        if GetWindowThreadProcessId(hwnd, &mut pid) == 0 || pid == 0 {
            return None;
        }
        let mut buf = [0u16; 32];
        let len = GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        let class = if len > 0 && (len as usize) < buf.len() - 1 {
            classify_class_name(&buf[..len as usize])
        } else {
            WindowClass::Other
        };
        let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        Some(WindowMeta {
            hwnd: hwnd as usize,
            pid,
            root: GetAncestor(hwnd, GA_ROOT) as usize,
            owner: GetWindow(hwnd, GW_OWNER) as usize,
            root_owner: GetAncestor(hwnd, GA_ROOTOWNER) as usize,
            is_child: style & WS_CHILD != 0,
            ex_style,
            class,
        })
    }

    unsafe fn read_tooltip_owner(meta: WindowMeta) -> (Option<WindowMeta>, bool) {
        if meta.class != WindowClass::Tooltip || meta.owner == 0 {
            return (None, true);
        }
        let owner_hwnd = meta.owner as HWND;
        if IsWindow(owner_hwnd) == 0 {
            return (None, false);
        }
        let owner_meta = if IsWindowVisible(owner_hwnd) != 0 && IsIconic(owner_hwnd) == 0 {
            read_window_meta(owner_hwnd)
        } else {
            None
        };
        let owner_alive = owner_meta.is_some() || IsWindow(owner_hwnd) != 0;
        (owner_meta, owner_alive)
    }

    unsafe fn inspect_above_window(above: HWND, bounds: &RECT, confirming: bool) -> AboveWindow {
        if IsWindowVisible(above) == 0 || IsIconic(above) != 0 {
            return AboveWindow::Ignored;
        }
        let mut rect = mem::zeroed();
        if GetWindowRect(above, &mut rect) == 0 {
            return if IsWindow(above) == 0 {
                AboveWindow::Disappeared
            } else {
                AboveWindow::Obstructed
            };
        }
        let mut overlap = mem::zeroed();
        if cloaked(above) == Some(true) {
            return AboveWindow::Ignored;
        }
        let overlaps = IntersectRect(&mut overlap, bounds, &rect) != 0;
        if overlaps {
            if !confirming {
                return if IsWindow(above) == 0 {
                    AboveWindow::Disappeared
                } else {
                    AboveWindow::Obstructed
                };
            }
            let Some(meta) = read_window_meta(above) else {
                return if IsWindow(above) == 0 {
                    AboveWindow::Disappeared
                } else {
                    AboveWindow::Obstructed
                };
            };
            let (owner_meta, owner_alive) = read_tooltip_owner(meta);
            AboveWindow::Overlay {
                overlaps: true,
                meta,
                owner_meta,
                owner_alive,
            }
        } else if confirming {
            let Some(meta) = read_window_meta(above) else {
                return if IsWindow(above) == 0 {
                    AboveWindow::Disappeared
                } else {
                    AboveWindow::Ignored
                };
            };
            let (owner_meta, owner_alive) = read_tooltip_owner(meta);
            AboveWindow::Overlay {
                overlaps: false,
                meta,
                owner_meta,
                owner_alive,
            }
        } else {
            AboveWindow::Ignored
        }
    }

    unsafe fn unobstructed(
        masks: &Masks,
        hwnd: HWND,
        bounds: &RECT,
        confirming: bool,
        allowed_dialog: &mut Option<usize>,
    ) -> bool {
        masks.traverse_unobstructed(
            hwnd as usize,
            confirming,
            allowed_dialog,
            || {
                let top = GetTopWindow(null_mut());
                (!top.is_null()).then_some(top as usize)
            },
            |current| {
                let following = GetWindow(current as HWND, GW_HWNDNEXT);
                (!following.is_null()).then_some(following as usize)
            },
            |current| IsWindow(current as HWND) != 0,
            |current| inspect_above_window(current as HWND, bounds, confirming),
        )
    }

    unsafe fn inspect(
        masks: &Masks,
        hwnd: HWND,
        confirming: bool,
        allowed_dialog: &mut Option<usize>,
    ) -> Option<Bounds> {
        let pid = masks.pid;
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
        if !unobstructed(masks, hwnd, &rect, confirming, allowed_dialog) || IsWindow(hwnd) == 0 ||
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

        fn is_confirm_dialog(&self, win: WindowMeta) -> bool {
            win.hwnd != 0 &&
                win.pid == self.pid &&
                win.root == win.hwnd &&
                !win.is_child &&
                win.class == WindowClass::Dialog &&
                win.owner != 0 &&
                win.root_owner == win.owner &&
                !self.handles.contains(&win.hwnd) &&
                self.handles.contains(&win.owner)
        }

        fn allows_overlay(
            &self,
            confirming: bool,
            allowed_dialog: &mut Option<usize>,
            saw_tooltip: &mut bool,
            win: WindowMeta,
            owner_meta: Option<WindowMeta>,
        ) -> bool {
            if !confirming {
                *saw_tooltip = false;
                return false;
            }
            if self.is_confirm_dialog(win) {
                *saw_tooltip = false;
                return match *allowed_dialog {
                    None => {
                        *allowed_dialog = Some(win.hwnd);
                        true
                    }
                    Some(existing) => existing == win.hwnd,
                };
            }
            if win.hwnd != 0 && win.pid == self.pid && win.root == win.hwnd && !win.is_child {
                if win.class == WindowClass::Tooltip {
                    let Some(dialog) = owner_meta else {
                        *saw_tooltip = false;
                        return false;
                    };
                    if dialog.hwnd == win.owner && self.is_confirm_dialog(dialog) {
                        let matched = match *allowed_dialog {
                            None => {
                                *allowed_dialog = Some(dialog.hwnd);
                                true
                            }
                            Some(existing) => existing == dialog.hwnd,
                        };
                        *saw_tooltip = matched;
                        return matched;
                    }
                } else if win.class == WindowClass::Shadow &&
                    *saw_tooltip &&
                    win.owner == 0 &&
                    win.ex_style & SHADOW_EXSTYLE == SHADOW_EXSTYLE {
                    *saw_tooltip = false;
                    return true;
                }
            }
            *saw_tooltip = false;
            false
        }

        fn traverse_unobstructed(
            &self,
            target: usize,
            confirming: bool,
            allowed_dialog: &mut Option<usize>,
            mut top: impl FnMut() -> Option<usize>,
            mut next: impl FnMut(usize) -> Option<usize>,
            mut is_alive: impl FnMut(usize) -> bool,
            mut inspect_above: impl FnMut(usize) -> AboveWindow,
        ) -> bool {
            for _ in 0..MAX_TRAVERSAL_ATTEMPTS {
                let mut attempt_dialog = *allowed_dialog;
                let mut saw_tooltip = false;
                let Some(mut above) = top() else { return false; };
                let mut retry = false;
                for _ in 0..256 {
                    if above == target {
                        *allowed_dialog = attempt_dialog;
                        return true;
                    }
                    match inspect_above(above) {
                        AboveWindow::Ignored => {}
                        AboveWindow::Disappeared => {
                            retry = true;
                            break;
                        }
                        AboveWindow::Obstructed => return false,
                        AboveWindow::Overlay {
                            overlaps,
                            meta,
                            owner_meta,
                            owner_alive,
                        } => {
                            if overlaps {
                                if !confirming {
                                    return false;
                                }
                                if !self.allows_overlay(
                                    confirming,
                                    &mut attempt_dialog,
                                    &mut saw_tooltip,
                                    meta,
                                    owner_meta,
                                ) {
                                    if !is_alive(above)
                                        || (meta.class == WindowClass::Tooltip
                                            && meta.owner != 0
                                            && !owner_alive)
                                    {
                                        retry = true;
                                        break;
                                    }
                                    return false;
                                }
                            } else if confirming {
                                let is_valid_tooltip = meta.class == WindowClass::Tooltip
                                    && self.allows_overlay(
                                        confirming,
                                        &mut attempt_dialog,
                                        &mut saw_tooltip,
                                        meta,
                                        owner_meta,
                                    );
                                if !is_valid_tooltip {
                                    saw_tooltip = false;
                                }
                            }
                        }
                    }
                    match next(above) {
                        Some(following) => above = following,
                        None if !is_alive(above) => {
                            retry = true;
                            break;
                        }
                        None => return false,
                    }
                }
                if !retry {
                    return false;
                }
            }
            false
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

        pub fn valid(&self, initial: bool, allow_confirm_dialog: bool) -> bool {
            let confirming = !initial && allow_confirm_dialog;
            let usable = || crate::desktop::user_desktop_active() && crate::desktop::locked() == Some(false);
            unsafe {
                if !usable() || (initial && DwmFlush() != 0) { return false; }
                let Some(screens) = displays() else { return false; };
                let mut allowed_dialog = None;
                self.matches(screens.clone(), |id, _| inspect(self, id as HWND, confirming, &mut allowed_dialog)) &&
                    displays().as_ref() == Some(&screens) && usable()
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn meta(hwnd: usize, pid: u32, owner: usize, class: WindowClass) -> WindowMeta {
            WindowMeta {
                hwnd,
                pid,
                root: hwnd,
                owner,
                root_owner: if owner == 0 { hwnd } else { owner },
                is_child: false,
                ex_style: 0,
                class,
            }
        }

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

        #[test]
        fn classifies_dialog_tooltip_and_shadow_classes() {
            let encode = |text: &str| text.encode_utf16().collect::<Vec<u16>>();
            assert_eq!(classify_class_name(&encode("#32770")), WindowClass::Dialog);
            assert_eq!(classify_class_name(&encode("tooltips_class32")), WindowClass::Tooltip);
            assert_eq!(classify_class_name(&encode("Tooltips_Class32")), WindowClass::Tooltip);
            assert_eq!(classify_class_name(&encode("SysShadow")), WindowClass::Shadow);
            assert_eq!(classify_class_name(&encode("sysshadow")), WindowClass::Shadow);
            assert_eq!(classify_class_name(&encode("Chrome_WidgetWin_1")), WindowClass::Other);
            assert_eq!(classify_class_name(&encode("")), WindowClass::Other);
        }

        #[test]
        fn allows_only_single_mask_owned_confirm_dialog_and_its_tooltip_during_confirm() {
            let masks = Masks::parse(b"cover 19 7,8\n").unwrap();
            let dialog = meta(99, 19, 7, WindowClass::Dialog);
            let mut allowed_dialog = None;
            let mut saw_tooltip = false;
            assert!(!masks.allows_overlay(false, &mut allowed_dialog, &mut saw_tooltip, dialog, None));
            assert_eq!(allowed_dialog, None);

            assert!(masks.allows_overlay(true, &mut allowed_dialog, &mut saw_tooltip, dialog, None));
            assert_eq!(allowed_dialog, Some(99));
            assert!(masks.allows_overlay(true, &mut allowed_dialog, &mut saw_tooltip, dialog, None));

            let second_dialog = meta(100, 19, 8, WindowClass::Dialog);
            assert!(!masks.allows_overlay(true, &mut allowed_dialog, &mut saw_tooltip, second_dialog, None));

            let tooltip = WindowMeta {
                root_owner: 7,
                ..meta(101, 19, 99, WindowClass::Tooltip)
            };
            assert!(masks.allows_overlay(true, &mut allowed_dialog, &mut saw_tooltip, tooltip, Some(dialog)));
            assert!(saw_tooltip);

            let shadow = WindowMeta {
                ex_style: SHADOW_EXSTYLE,
                ..meta(102, 19, 0, WindowClass::Shadow)
            };
            assert!(masks.allows_overlay(true, &mut allowed_dialog, &mut saw_tooltip, shadow, None));
            assert!(!saw_tooltip);
            assert!(!masks.allows_overlay(true, &mut allowed_dialog, &mut saw_tooltip, shadow, None));

            let mut fresh_dialog = None;
            let mut fresh_tooltip = false;
            assert!(masks.allows_overlay(true, &mut fresh_dialog, &mut fresh_tooltip, tooltip, Some(dialog)));
            assert_eq!(fresh_dialog, Some(99));
            assert!(masks.allows_overlay(true, &mut fresh_dialog, &mut fresh_tooltip, dialog, None));
        }

        #[test]
        fn rejects_spoofed_same_pid_or_unowned_overlays_during_confirm() {
            let masks = Masks::parse(b"cover 19 7,8\n").unwrap();
            let dialog = meta(99, 19, 7, WindowClass::Dialog);
            let cases = [
                meta(99, 20, 7, WindowClass::Dialog),
                meta(99, 19, 0, WindowClass::Dialog),
                meta(99, 19, 500, WindowClass::Dialog),
                meta(99, 19, 7, WindowClass::Other),
                meta(99, 19, 0, WindowClass::Other),
                meta(7, 19, 8, WindowClass::Dialog),
                WindowMeta { root: 7, ..dialog },
                WindowMeta { is_child: true, ..dialog },
                WindowMeta { root_owner: 500, ..dialog },
            ];
            for case in cases {
                let mut allowed_dialog = None;
                let mut saw_tooltip = false;
                assert!(!masks.allows_overlay(true, &mut allowed_dialog, &mut saw_tooltip, case, None));
            }
            let mut allowed_dialog = None;
            let mut saw_tooltip = false;
            let orphan_tooltip = meta(101, 19, 99, WindowClass::Tooltip);
            assert!(!masks.allows_overlay(true, &mut allowed_dialog, &mut saw_tooltip, orphan_tooltip, None));
            let foreign_dialog = meta(99, 20, 7, WindowClass::Dialog);
            assert!(!masks.allows_overlay(true, &mut allowed_dialog, &mut saw_tooltip, orphan_tooltip, Some(foreign_dialog)));
        }

        #[test]
        fn retries_fresh_traversal_when_approved_overlay_disappears_mid_walk() {
            let masks = Masks::parse(b"cover 19 7,8\n").unwrap();
            let dialog = meta(99, 19, 7, WindowClass::Dialog);
            let tooltip = WindowMeta {
                root_owner: 7,
                ..meta(101, 19, 99, WindowClass::Tooltip)
            };

            let mut attempts = 0usize;
            let mut allowed_dialog = None;
            let ok = masks.traverse_unobstructed(
                7,
                true,
                &mut allowed_dialog,
                || {
                    attempts += 1;
                    Some(if attempts == 1 { 99 } else { 7 })
                },
                |_| None,
                |hwnd| hwnd != 99,
                |hwnd| {
                    assert_eq!(hwnd, 99);
                    AboveWindow::Overlay {
                        overlaps: true,
                        meta: dialog,
                        owner_meta: None,
                        owner_alive: true,
                    }
                },
            );
            assert!(ok);
            assert_eq!(attempts, 2);
            assert_eq!(allowed_dialog, None);

            let mut tooltip_attempts = 0usize;
            let mut tooltip_dialog = None;
            let tooltip_ok = masks.traverse_unobstructed(
                7,
                true,
                &mut tooltip_dialog,
                || {
                    tooltip_attempts += 1;
                    Some(if tooltip_attempts == 1 { 101 } else { 99 })
                },
                |hwnd| (hwnd == 99).then_some(7),
                |hwnd| hwnd != 101,
                |hwnd| match hwnd {
                    101 => AboveWindow::Overlay {
                        overlaps: true,
                        meta: tooltip,
                        owner_meta: Some(dialog),
                        owner_alive: true,
                    },
                    99 => AboveWindow::Overlay {
                        overlaps: true,
                        meta: dialog,
                        owner_meta: None,
                        owner_alive: true,
                    },
                    _ => AboveWindow::Ignored,
                },
            );
            assert!(tooltip_ok);
            assert_eq!(tooltip_attempts, 2);
            assert_eq!(tooltip_dialog, Some(99));
        }

        #[test]
        fn fails_without_retry_on_live_obstruction_or_missing_mask_and_bounds_retries() {
            let masks = Masks::parse(b"cover 19 7,8\n").unwrap();
            let foreign = meta(200, 20, 0, WindowClass::Other);
            let dialog = meta(99, 19, 7, WindowClass::Dialog);

            let mut obstruction_attempts = 0usize;
            let mut allowed = None;
            assert!(!masks.traverse_unobstructed(
                7,
                true,
                &mut allowed,
                || {
                    obstruction_attempts += 1;
                    Some(200)
                },
                |_| Some(7),
                |_| true,
                |_| AboveWindow::Overlay {
                    overlaps: true,
                    meta: foreign,
                    owner_meta: None,
                    owner_alive: true,
                },
            ));
            assert_eq!(obstruction_attempts, 1);

            let mut missing_attempts = 0usize;
            let mut missing_allowed = None;
            assert!(!masks.traverse_unobstructed(
                7,
                true,
                &mut missing_allowed,
                || {
                    missing_attempts += 1;
                    Some(99)
                },
                |_| None,
                |_| true,
                |_| AboveWindow::Overlay {
                    overlaps: true,
                    meta: dialog,
                    owner_meta: None,
                    owner_alive: true,
                },
            ));
            assert_eq!(missing_attempts, 1);
            assert_eq!(missing_allowed, None);

            let mut retry_attempts = 0usize;
            let mut retry_allowed = None;
            assert!(!masks.traverse_unobstructed(
                7,
                true,
                &mut retry_allowed,
                || {
                    retry_attempts += 1;
                    Some(99)
                },
                |_| None,
                |_| false,
                |_| AboveWindow::Overlay {
                    overlaps: true,
                    meta: dialog,
                    owner_meta: None,
                    owner_alive: true,
                },
            ));
            assert_eq!(retry_attempts, MAX_TRAVERSAL_ATTEMPTS);
            assert_eq!(retry_allowed, None);
        }
    }
}

fn should_restore_foreground(has_masks: bool, ex_style: u32) -> bool {
    !has_masks || ex_style & WS_EX_TOPMOST == 0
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
                        if masks.is_some() || !next.valid(true, false) { break; }
                        masks = Some(next);
                        status("covered");
                    }
                    0 if masks.is_some() => {
                        let confirming = GATE.with(|gate| gate.borrow().phase == 2);
                        if !masks.as_ref().is_some_and(|value| value.valid(false, confirming)) { break; }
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
                            let ex_style = GetWindowLongW(previous_window, GWL_EXSTYLE) as u32;
                            if should_restore_foreground(masks.is_some(), ex_style) {
                                SetForegroundWindow(previous_window);
                            }
                            previous_window = std::ptr::null_mut();
                        }
                        GATE.with(|gate| gate.borrow_mut().phase = 0);
                        status("ready");
                    }
                    _ => (),
                }
                io::stdout().flush().ok();
            } else if message.message == WM_TIMER {
                let confirming = GATE.with(|gate| gate.borrow().phase == 2);
                if masks.as_ref().is_some_and(|value| !value.valid(false, confirming)) { break; }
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
    use super::{should_restore_foreground, Gate};
    use windows_sys::Win32::UI::WindowsAndMessaging::WS_EX_TOPMOST;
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

    #[test]
    fn restores_foreground_only_when_not_topmost_under_masks() {
        assert!(should_restore_foreground(false, WS_EX_TOPMOST));
        assert!(should_restore_foreground(true, 0));
        assert!(!should_restore_foreground(true, WS_EX_TOPMOST));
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
