use std::{
    cell::RefCell,
    collections::HashSet,
    io::{self, BufRead, Read, Write},
    mem,
    ptr::null_mut,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::*,
    System::Threading::GetCurrentThreadId,
    UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};

const VK_LWIN_U32: u32 = 0x5B;
const VK_RWIN_U32: u32 = 0x5C;
const VK_TAB_U32: u32 = 0x09;
const VK_ESCAPE_U32: u32 = 0x1B;
const VK_SPACE_U32: u32 = 0x20;
const VK_F4_U32: u32 = 0x73;
const COMMAND_PING: u32 = WM_APP + 1;

pub fn vk_to_code(vk: u32) -> Option<&'static str> {
    if (0x41..=0x5A).contains(&vk) {
        const LETTERS: [&str; 26] = [
            "KeyA", "KeyB", "KeyC", "KeyD", "KeyE", "KeyF", "KeyG", "KeyH", "KeyI", "KeyJ", "KeyK",
            "KeyL", "KeyM", "KeyN", "KeyO", "KeyP", "KeyQ", "KeyR", "KeyS", "KeyT", "KeyU", "KeyV",
            "KeyW", "KeyX", "KeyY", "KeyZ",
        ];
        return Some(LETTERS[(vk - 0x41) as usize]);
    }
    if (0x30..=0x39).contains(&vk) {
        const DIGITS: [&str; 10] = [
            "Digit0", "Digit1", "Digit2", "Digit3", "Digit4", "Digit5", "Digit6", "Digit7",
            "Digit8", "Digit9",
        ];
        return Some(DIGITS[(vk - 0x30) as usize]);
    }
    if (0x70..=0x7B).contains(&vk) {
        const FKEYS: [&str; 12] = [
            "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
        ];
        return Some(FKEYS[(vk - 0x70) as usize]);
    }
    Some(match vk {
        0x0D => "Enter",
        0x1B => "Escape",
        0x09 => "Tab",
        0x20 => "Space",
        0x08 => "Backspace",
        0x2E => "Delete",
        0x2D => "Insert",
        0x24 => "Home",
        0x23 => "End",
        0x21 => "PageUp",
        0x22 => "PageDown",
        0x26 => "ArrowUp",
        0x28 => "ArrowDown",
        0x25 => "ArrowLeft",
        0x27 => "ArrowRight",
        0xA0 | 0xA1 | 0x10 => "ShiftLeft",
        0xA2 | 0xA3 | 0x11 => "ControlLeft",
        0xA4 | 0xA5 | 0x12 => "AltLeft",
        0x5B | 0x5C => "MetaLeft",
        0xBD => "Minus",
        0xBB => "Equal",
        0xDB => "BracketLeft",
        0xDD => "BracketRight",
        0xDC => "Backslash",
        0xBA => "Semicolon",
        0xDE => "Quote",
        0xC0 => "Backquote",
        0xBC => "Comma",
        0xBE => "Period",
        0xBF => "Slash",
        _ => return None,
    })
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Pass,
    Escape,
    Forward { code: &'static str, down: bool, meta: bool },
}

pub struct ShortcutGate {
    pub active: bool,
    win_held: bool,
    intercepted: HashSet<u32>,
}

impl Default for ShortcutGate {
    fn default() -> Self {
        Self {
            active: true,
            win_held: false,
            intercepted: HashSet::new(),
        }
    }
}

impl ShortcutGate {
    pub fn handle(
        &mut self,
        vk: u32,
        down: bool,
        ctrl: bool,
        alt: bool,
        foreground_matches: bool,
    ) -> Decision {
        if !self.active {
            return Decision::Pass;
        }
        if !down && matches!(vk, VK_LWIN_U32 | VK_RWIN_U32) {
            self.win_held = false;
            if self.intercepted.remove(&vk) {
                return Decision::Forward {
                    code: "MetaLeft",
                    down: false,
                    meta: false,
                };
            }
            return Decision::Pass;
        }
        if !down && self.intercepted.remove(&vk) {
            return match vk_to_code(vk) {
                Some(code) => Decision::Forward {
                    code,
                    down: false,
                    meta: self.win_held,
                },
                None => Decision::Pass,
            };
        }
        if !foreground_matches {
            return Decision::Pass;
        }
        if down && vk == VK_ESCAPE_U32 && ctrl && alt {
            self.active = false;
            self.win_held = false;
            self.intercepted.clear();
            return Decision::Escape;
        }
        if down && matches!(vk, VK_LWIN_U32 | VK_RWIN_U32) {
            self.win_held = true;
            self.intercepted.insert(vk);
            return Decision::Forward {
                code: "MetaLeft",
                down: true,
                meta: true,
            };
        }
        if down {
            let system_combo = self.win_held
                || (alt && matches!(vk, VK_TAB_U32 | VK_ESCAPE_U32 | VK_SPACE_U32 | VK_F4_U32))
                || (ctrl && !alt && vk == VK_ESCAPE_U32);
            if system_combo {
                if let Some(code) = vk_to_code(vk) {
                    self.intercepted.insert(vk);
                    return Decision::Forward {
                        code,
                        down: true,
                        meta: self.win_held,
                    };
                }
            }
        }
        Decision::Pass
    }
}

struct HookState {
    target_hwnd: HWND,
    gate: ShortcutGate,
}

thread_local! {
    static STATE: RefCell<Option<HookState>> = const { RefCell::new(None) };
}

fn emit(line: &str) {
    let mut out = io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

unsafe fn key_down(vk: i32) -> bool {
    (GetAsyncKeyState(vk) as u16 & 0x8000) != 0
}

unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let info = &*(lparam as *const KBDLLHOOKSTRUCT);
        if (info.flags & LLKHF_INJECTED) == 0 {
            let down = matches!(wparam as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
            let up = matches!(wparam as u32, WM_KEYUP | WM_SYSKEYUP);
            if down || up {
                let ctrl = key_down(VK_CONTROL as i32);
                let alt = (info.flags & LLKHF_ALTDOWN) != 0 || key_down(VK_MENU as i32);
                let shift = key_down(VK_SHIFT as i32);
                let decision = STATE.with(|cell| {
                    let mut borrow = cell.borrow_mut();
                    let Some(state) = borrow.as_mut() else {
                        return Decision::Pass;
                    };
                    let fg = GetForegroundWindow() == state.target_hwnd;
                    state.gate.handle(info.vkCode, down, ctrl, alt, fg)
                });
                match decision {
                    Decision::Pass => {}
                    Decision::Escape => {
                        emit(r#"{"type":"escape"}"#);
                        PostQuitMessage(0);
                        return 1;
                    }
                    Decision::Forward {
                        code: key_code,
                        down: is_down,
                        meta,
                    } => {
                        let line = serde_json::json!({
                            "type": "key",
                            "code": key_code,
                            "down": is_down,
                            "ctrl": ctrl,
                            "alt": alt,
                            "shift": shift,
                            "meta": meta,
                            "repeat": false,
                        })
                        .to_string();
                        emit(&line);
                        return 1;
                    }
                }
            }
        }
    }
    CallNextHookEx(null_mut(), code, wparam, lparam)
}

struct HookGuard(HHOOK);
impl Drop for HookGuard {
    fn drop(&mut self) {
        unsafe {
            UnhookWindowsHookEx(self.0);
        }
    }
}

pub fn run(target_hwnd: isize) {
    if target_hwnd == 0 {
        std::process::exit(2);
    }
    let hwnd = target_hwnd as HWND;
    if unsafe { IsWindow(hwnd) } == 0 {
        std::process::exit(2);
    }
    STATE.with(|cell| {
        *cell.borrow_mut() = Some(HookState {
            target_hwnd: hwnd,
            gate: ShortcutGate::default(),
        });
    });
    unsafe {
        let mut msg: MSG = mem::zeroed();
        PeekMessageW(&mut msg, null_mut(), 0, 0, PM_NOREMOVE);
        let thread = GetCurrentThreadId();
        let raw_hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), null_mut(), 0);
        if raw_hook.is_null() {
            std::process::exit(2);
        }
        let _guard = HookGuard(raw_hook);
        std::thread::spawn(move || {
            let mut stdin = io::stdin().lock();
            loop {
                let mut bytes = Vec::new();
                match stdin.by_ref().take(32).read_until(b'\n', &mut bytes) {
                    Ok(0) | Err(_) => break,
                    Ok(_) if bytes == b"ping\n" => {
                        if PostThreadMessageW(thread, COMMAND_PING, 0, 0) == 0 {
                            break;
                        }
                    }
                    Ok(_) => break,
                }
            }
            PostThreadMessageW(thread, WM_QUIT, 0, 0);
        });
        if SetTimer(null_mut(), 1, 500, None) == 0 {
            std::process::exit(2);
        }
        let mut last_ping = Instant::now();
        emit("ready");
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            if msg.message == COMMAND_PING {
                last_ping = Instant::now();
            } else if msg.message == WM_TIMER {
                if Instant::now().duration_since(last_ping) > Duration::from_secs(4)
                    || IsWindow(hwnd) == 0
                {
                    break;
                }
            }
        }
    }
    STATE.with(|cell| {
        *cell.borrow_mut() = None;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intercepts_system_shortcuts_and_keeps_plain_typing_and_escape() {
        let mut gate = ShortcutGate::default();
        assert_eq!(gate.handle(0x41, true, false, false, true), Decision::Pass);
        assert_eq!(gate.handle(0x43, true, true, false, true), Decision::Pass);
        assert_eq!(gate.handle(VK_TAB_U32, true, false, true, false), Decision::Pass);

        assert_eq!(
            gate.handle(VK_TAB_U32, true, false, true, true),
            Decision::Forward { code: "Tab", down: true, meta: false }
        );
        assert_eq!(
            gate.handle(VK_TAB_U32, false, false, false, false),
            Decision::Forward { code: "Tab", down: false, meta: false }
        );

        assert_eq!(
            gate.handle(VK_LWIN_U32, true, false, false, true),
            Decision::Forward { code: "MetaLeft", down: true, meta: true }
        );
        assert_eq!(
            gate.handle(0x44, true, false, false, true),
            Decision::Forward { code: "KeyD", down: true, meta: true }
        );
        assert_eq!(
            gate.handle(0x44, false, false, false, true),
            Decision::Forward { code: "KeyD", down: false, meta: true }
        );
        assert_eq!(
            gate.handle(VK_LWIN_U32, false, false, false, true),
            Decision::Forward { code: "MetaLeft", down: false, meta: false }
        );

        assert_eq!(
            gate.handle(VK_F4_U32, true, false, true, true),
            Decision::Forward { code: "F4", down: true, meta: false }
        );
        assert_eq!(
            gate.handle(VK_F4_U32, false, false, true, true),
            Decision::Forward { code: "F4", down: false, meta: false }
        );
        assert_eq!(
            gate.handle(VK_ESCAPE_U32, true, true, false, true),
            Decision::Forward { code: "Escape", down: true, meta: false }
        );
        assert_eq!(
            gate.handle(VK_ESCAPE_U32, false, true, false, true),
            Decision::Forward { code: "Escape", down: false, meta: false }
        );

        assert_eq!(
            gate.handle(VK_ESCAPE_U32, true, true, true, true),
            Decision::Escape
        );
        assert!(!gate.active);
        assert_eq!(gate.handle(VK_TAB_U32, true, false, true, true), Decision::Pass);
    }
}
