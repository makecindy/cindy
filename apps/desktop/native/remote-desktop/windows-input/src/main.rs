use serde_json::Value;
use std::{
    collections::HashSet,
    io::{self, BufRead, Read, Write},
    sync::mpsc,
    time::Duration,
};
use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::UI::{HiDpi::*, Input::KeyboardAndMouse::*, WindowsAndMessaging::*};
mod clipboard;
mod desktop;
mod display_modes;
mod mute;
mod editable;
mod scroll;
mod selection;
mod shortcuts;
mod privacy;
mod standby;
mod verify;

static FAILED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn write_line_to(out: &mut impl Write, line: &str) -> bool {
    writeln!(out, "{line}").is_ok() && out.flush().is_ok()
}

fn write_line(line: &str) -> bool {
    write_line_to(&mut io::stdout().lock(), line)
}

fn input_batch(line: &[u8], desktop_changed: bool, input_held: bool) -> Option<Vec<Value>> {
    let events: Vec<Value> = serde_json::from_slice(line).ok()?;
    if events.len() > 64 || (desktop_changed && (input_held || !events.is_empty())) {
        return None;
    }
    Some(events)
}

fn send(input: INPUT) -> bool {
    let ok = unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) == 1 };
    if !ok {
        let status = unsafe { GetLastError() };
        if !FAILED.swap(true, std::sync::atomic::Ordering::SeqCst) {
            let _ = write_line(&format!("error send_input {status}"));
        }
    }
    ok
}
fn is_extended_key(code: u16) -> bool {
    matches!(
        code,
        0x21..=0x28 | 0x2d | 0x2e | 0x5b | 0x5c | 0xa3 | 0xa5
    )
}
fn keyboard_input(code: u16, down: bool, unicode: bool, scan: u16) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: if unicode { 0 } else { code },
                wScan: if unicode { code } else { scan },
                dwFlags: (if down { 0 } else { KEYEVENTF_KEYUP })
                    | (if unicode {
                        KEYEVENTF_UNICODE
                    } else if is_extended_key(code) {
                        KEYEVENTF_EXTENDEDKEY
                    } else {
                        0
                    }),
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}
fn key(code: u16, down: bool, unicode: bool) -> bool {
    let scan = if unicode {
        code
    } else {
        unsafe { (MapVirtualKeyW(code as u32, MAPVK_VK_TO_VSC) & 0xff) as u16 }
    };
    send(keyboard_input(code, down, unicode, scan))
}
fn mouse(flags: u32, dx: i32, dy: i32, data: u32) -> bool {
    send(INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    })
}

#[derive(Default)]
struct MouseButtons {
    held: HashSet<u64>,
    swapped: bool,
}

impl MouseButtons {
    fn event(&mut self, logical: u64, down: bool, swapped: bool, send: impl FnOnce(u32) -> bool) {
        if logical != 1 && !self.held.contains(&0) && !self.held.contains(&2) {
            self.swapped = swapped;
        }
        let physical = match (logical, self.swapped) {
            (0, true) => 2,
            (2, true) => 0,
            _ => logical,
        };
        if down {
            self.held.insert(physical);
        }
        if send(button_flags(physical, down)) && !down {
            self.held.remove(&physical);
        }
    }

    fn release(&mut self, mut send: impl FnMut(u32) -> bool) {
        self.held.retain(|&b| !send(button_flags(b, false)));
    }
}

fn button_flags(physical: u64, down: bool) -> u32 {
    match (physical, down) {
        (0, true) => MOUSEEVENTF_LEFTDOWN,
        (0, false) => MOUSEEVENTF_LEFTUP,
        (1, true) => MOUSEEVENTF_MIDDLEDOWN,
        (1, false) => MOUSEEVENTF_MIDDLEUP,
        (2, true) => MOUSEEVENTF_RIGHTDOWN,
        _ => MOUSEEVENTF_RIGHTUP,
    }
}

fn send_button(flags: u32) -> bool {
    mouse(flags, 0, 0, 0)
}

fn code(s: &str) -> Option<u16> {
    if s.len() == 4 && s.starts_with("Key") && s.as_bytes()[3].is_ascii_uppercase() {
        return Some(s.as_bytes()[3] as u16);
    }
    if s.len() == 6 && s.starts_with("Digit") && s.as_bytes()[5].is_ascii_digit() {
        return Some(s.as_bytes()[5] as u16);
    }
    if let Some(n) = s.strip_prefix('F').and_then(|v| v.parse::<u16>().ok()) {
        if (1..=12).contains(&n) {
            return Some(0x6f + n);
        }
    }
    Some(match s {
        "Enter" => 13,
        "Escape" => 27,
        "Tab" => 9,
        "Space" => 32,
        "Backspace" => 8,
        "Delete" => 46,
        "Insert" => 45,
        "Home" => 36,
        "End" => 35,
        "PageUp" => 33,
        "PageDown" => 34,
        "ArrowUp" => 38,
        "ArrowDown" => 40,
        "ArrowLeft" => 37,
        "ArrowRight" => 39,
        "CapsLock" => 0x14,
        "ShiftLeft" => 0xa0,
        "ShiftRight" => 0xa1,
        "ControlLeft" => 0xa2,
        "ControlRight" => 0xa3,
        "AltLeft" => 0xa4,
        "AltRight" => 0xa5,
        "MetaLeft" => 0x5b,
        "MetaRight" => 0x5c,
        "Minus" => 0xbd,
        "Equal" => 0xbb,
        "BracketLeft" => 0xdb,
        "BracketRight" => 0xdd,
        "Backslash" => 0xdc,
        "Semicolon" => 0xba,
        "Quote" => 0xde,
        "Backquote" => 0xc0,
        "Comma" => 0xbc,
        "Period" => 0xbe,
        "Slash" => 0xbf,
        _ => return None,
    })
}
fn is_lock_chord(keys: &HashSet<u16>, vk: u16, down: bool) -> bool {
    down
        && vk == b'L' as u16
        && (keys.contains(&0x5b) || keys.contains(&0x5c))
        && !keys.contains(&0xa0)
        && !keys.contains(&0xa1)
        && !keys.contains(&0xa2)
        && !keys.contains(&0xa3)
        && !keys.contains(&0xa4)
        && !keys.contains(&0xa5)
}

fn release(keys: &mut HashSet<u16>, buttons: &mut MouseButtons) {
    for k in keys.clone() {
        if key(k, false, false) {
            keys.remove(&k);
        }
    }
    buttons.release(send_button);
}
fn clipboard_counter() -> Result<u32, ()> {
    use windows_sys::Win32::System::{DataExchange::*, StationsAndDesktops::*};
    unsafe {
        let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if desktop.is_null() { return Err(()); }
        let mut name = [0u16; 256];
        let mut needed = 0;
        let ok = GetUserObjectInformationW(desktop, UOI_NAME, name.as_mut_ptr().cast(), 512, &mut needed);
        CloseDesktop(desktop);
        let length = name.iter().position(|c| *c == 0).unwrap_or(name.len());
        if ok == 0 || String::from_utf16_lossy(&name[..length]) != "Default" { return Err(()); }
        Ok(GetClipboardSequenceNumber())
    }
}
fn counter_session() {
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            let mut line = Vec::new();
            match input.by_ref().take(34).read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) if line.len() > 33 || line.last() != Some(&b'\n') => break,
                Ok(_) => if tx.send(line).is_err() { break; },
            }
        }
    });
    while let Ok(line) = rx.recv_timeout(Duration::from_secs(5)) {
        let Ok(line) = std::str::from_utf8(&line) else { break; };
        let parts: Vec<_> = line.trim_end().split(' ').collect();
        if parts.len() != 2 || parts[0].len() > 16 || parts[0].parse::<u64>().is_err()
            || !["0", "1"].contains(&parts[1]) { break; }
        let value = clipboard_counter().map(|v| v.to_string()).unwrap_or_else(|_| "unavailable".into());
        if !write_line(&format!("{} {}", parts[0], value)) { break; }
    }
}
fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("--host-mute") => {
            if !mute::run() {
                std::process::exit(2);
            }
            return;
        }
        Some(flag @ ("--editable-check" | "--editable-at")) => {
            let check = flag == "--editable-check";
            let answer = match (check, editable::run(check)) {
                (true, Ok(true)) => "editable-v1",
                (false, Ok(true)) => "editable",
                (false, Err(())) => std::process::exit(2),
                _ => "other",
            };
            let _ = write_line(answer);
            return;
        }
        Some("--privacy-screen-check") => return standby::run(true),
        Some("--privacy-screen") => return standby::run(false),
        Some("--display-modes-available") => {
            if !display_modes::check_available() {
                std::process::exit(2);
            }
            let _ = write_line("available");
            return;
        }
        Some("--display-modes") => {
            let args: Vec<String> = std::env::args().skip(2).collect();
            match display_modes::list_modes_for_rect(&args) {
                Ok(json) => {
                    let _ = write_line(&json);
                }
                Err(_) => std::process::exit(2),
            }
            return;
        }
        Some("--display-mode") => {
            let args: Vec<String> = std::env::args().skip(2).collect();
            if display_modes::apply_mode_args(&args).is_err() {
                std::process::exit(3);
            }
            let _ = write_line("ready");
            return;
        }
        Some("--display-mode-restore") => {
            let args: Vec<String> = std::env::args().skip(2).collect();
            if display_modes::restore_mode_args(&args).is_err() {
                std::process::exit(3);
            }
            let _ = write_line("ready");
            return;
        }
        Some("--clipboard-probe") => { let _ = write_line("clipboard-v1"); return; }
        Some("--clipboard-transfer") => { clipboard::run(); return; }
        Some("--lock-screen") => {
            if !desktop::lock() { std::process::exit(2); }
            let _ = write_line("locked");
            return;
        }
        Some("--lock-state") => {
            let _ = write_line(match desktop::locked() {
                Some(true) => "locked", Some(false) => "unlocked", None => "unavailable",
            });
            return;
        }
        Some("--away-guard") => { privacy::run(true); return; }
        Some("--viewer-shortcuts") => {
            let hwnd = std::env::args().nth(2).and_then(|value| value.parse::<isize>().ok()).unwrap_or(0);
            shortcuts::run(hwnd);
            return;
        }
        Some("--verify-owner") => {
            let window = std::env::args().nth(2).and_then(|value| value.parse::<isize>().ok());
            let reason: String = std::env::args().nth(3).unwrap_or_default().chars().take(200).collect();
            let _ = write_line(match window.map(|window| verify::verify(window, &reason)) {
                Some(Some(true)) => "verified",
                Some(Some(false)) => "denied",
                _ => "unavailable",
            });
            return;
        }
        _ => (),
    }

    if std::env::args().nth(1).as_deref() == Some("--clipboard-counter") {
        counter_session();
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--privacy-input") {
        privacy::run(false);
        return;
    }
    if matches!(std::env::args().nth(1).as_deref(), Some("--clipboard-selection" | "--clipboard-content-selection")) {
        match selection::read(std::env::args().nth(1).as_deref() == Some("--clipboard-content-selection")) {
            Ok(text) => {
                let _ = write_line(&serde_json::json!({"text":text}).to_string());
            }
            Err(selection::SelectionError::Protected) => std::process::exit(3),
            Err(selection::SelectionError::TooLong) => std::process::exit(4),
            Err(selection::SelectionError::Unavailable) => std::process::exit(2),
        }
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--clipboard-version") {
        match clipboard_counter() {
            Ok(value) => {
                let _ = write_line(&value.to_string());
            }
            Err(_) => std::process::exit(2),
        }
        return;
    }

    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let (tx, rx) = mpsc::sync_channel(64);
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            let mut line = Vec::new();
            match input.by_ref().take(32_769).read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) if line.len() > 32_768 || line.last() != Some(&b'\n') => break,
                Ok(_) => {
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let mut keys = HashSet::new();
    let mut buttons = MouseButtons::default();
    let mut scroll = scroll::ScrollAccumulator::new();
    let report_desktop = std::env::args().nth(1).as_deref() == Some("--editable-input");
    let mut desktop = desktop::InputDesktop::new();
    if let Err(status) = desktop.bind() {
        let _ = write_line(&format!("error input_desktop {status}"));
        return;
    }
    if !write_line("ready") {
        return;
    }
    'input: loop {
        let line = match rx.recv_timeout(Duration::from_secs(5)) {
            Ok(line) => line,
            Err(mpsc::RecvTimeoutError::Timeout) => break,
            Err(_) => break,
        };
        let desktop_changed = match desktop.bind() {
            Ok(changed) => changed,
            Err(status) => {
                let _ = write_line(&format!("error input_desktop {status}"));
                break;
            }
        };
        let input_held = !keys.is_empty() || !buttons.held.is_empty();
        let Some(events) = input_batch(&line, desktop_changed, input_held) else {
            break;
        };
        if desktop_changed {
            scroll.reset();
        }
        let probe_button = report_desktop
            && events.iter().any(|e| e["kind"] == "button" && e["button"] == 0);
        let normal_before = probe_button && selection::require_normal_desktop().is_ok();
        for (index, e) in events.into_iter().enumerate() {
            if (index > 0 || probe_button) && desktop.bind() != Ok(false) {
                break 'input;
            }
            if FAILED.load(std::sync::atomic::Ordering::SeqCst) {
                release(&mut keys, &mut buttons);
                scroll.reset();
                break;
            }
            let kind = e["kind"].as_str().unwrap_or("");
            match kind {
                "release" => {
                    release(&mut keys, &mut buttons);
                    scroll.reset();
                }
                "move" | "button" => {
                    if let (Some(x), Some(y)) = (e["x"].as_f64(), e["y"].as_f64()) {
                        unsafe {
                            let left = GetSystemMetrics(SM_XVIRTUALSCREEN);
                            let top = GetSystemMetrics(SM_YVIRTUALSCREEN);
                            let w = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(2);
                            let h = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(2);
                            mouse(
                                MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                                (((x - left as f64) * 65535.0) / (w - 1) as f64) as i32,
                                (((y - top as f64) * 65535.0) / (h - 1) as f64) as i32,
                                0,
                            );
                        }
                    }
                    if kind == "button" {
                        if let (Some(b), Some(down)) = (e["button"].as_u64(), e["down"].as_bool()) {
                            if b <= 2 {
                                let swapped = unsafe { GetSystemMetrics(SM_SWAPBUTTON) != 0 };
                                buttons.event(b, down, swapped, send_button);
                            }
                        }
                    }
                }
                "key" => {
                    if let (Some(c), Some(down)) =
                        (e["code"].as_str().and_then(code), e["down"].as_bool())
                    {
                        if is_lock_chord(&keys, c, down) {
                            release(&mut keys, &mut buttons);
                            let _ = desktop::lock_now();
                        } else {
                            if down {
                                keys.insert(c);
                            }
                            if key(c, down, false) && !down {
                                keys.remove(&c);
                            }
                        }
                    }
                }
                "text" => {
                    if let Some(text) = e["text"].as_str() {
                        for c in text.encode_utf16().take(4096) {
                            if desktop.bind() != Ok(false) {
                                break 'input;
                            }
                            key(c, true, true);
                            key(c, false, true);
                        }
                    }
                }
                "scroll" => {
                    let (dx, dy) = scroll.step(
                        e["dx"].as_f64().unwrap_or(0.0),
                        e["dy"].as_f64().unwrap_or(0.0),
                    );
                    if dy != 0 {
                        mouse(MOUSEEVENTF_WHEEL, 0, 0, (-dy) as u32);
                    }
                    if dx != 0 {
                        mouse(MOUSEEVENTF_HWHEEL, 0, 0, dx as u32);
                    }
                }
                "switchInputSource" => {
                    release(&mut keys, &mut buttons);
                    let layouts = unsafe { GetKeyboardLayoutList(0, std::ptr::null_mut()) };
                    let modifier = if layouts > 1 { 0x5b } else { 0xa2 };
                    key(modifier, true, false);
                    key(0x20, true, false);
                    key(0x20, false, false);
                    key(modifier, false, false);
                }
                _ => (),
            }
        }
        if FAILED.load(std::sync::atomic::Ordering::SeqCst) {
            break;
        }
        let reply = if normal_before && selection::require_normal_desktop().is_ok() {
            "ok normal-desktop"
        } else {
            "ok"
        };
        if !write_line(reply) {
            break;
        }
    }
    release(&mut keys, &mut buttons);
}

#[cfg(test)]
mod button_tests {
    use super::*;

    #[test]
    fn logical_buttons_follow_the_target_layout() {
        for (swapped, b, press, lift) in [
            (true, 0, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            (true, 2, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            (false, 0, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            (false, 2, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            (false, 1, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
            (true, 1, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        ] {
            let mut buttons = MouseButtons::default();
            let mut flags = Vec::new();
            for down in [true, false] {
                buttons.event(b, down, swapped, |flag| {
                    flags.push(flag);
                    true
                });
            }
            assert!(buttons.held.is_empty());
            assert_eq!(flags, [press, lift], "swapped={swapped}, button={b}");
        }
    }

    #[test]
    fn a_layout_change_applies_after_both_buttons_are_up() {
        let mut buttons = MouseButtons::default();
        let mut flags = Vec::new();
        let mut send = |flag| {
            flags.push(flag);
            true
        };
        buttons.event(0, true, true, &mut send);
        buttons.event(2, true, false, &mut send);
        buttons.event(0, false, false, &mut send);
        buttons.event(2, false, false, &mut send);
        buttons.event(0, true, false, &mut send);
        buttons.release(&mut send);
        assert!(buttons.held.is_empty());
        assert_eq!(
            flags,
            [
                MOUSEEVENTF_RIGHTDOWN,
                MOUSEEVENTF_LEFTDOWN,
                MOUSEEVENTF_RIGHTUP,
                MOUSEEVENTF_LEFTUP,
                MOUSEEVENTF_LEFTDOWN,
                MOUSEEVENTF_LEFTUP,
            ]
        );
    }

    #[test]
    fn disconnect_during_a_swapped_drag_releases_the_physical_right_button_once() {
        let mut buttons = MouseButtons::default();
        let mut flags = Vec::new();
        let mut send = |flag| {
            flags.push(flag);
            true
        };
        buttons.event(0, true, true, &mut send);
        let moves = br#"[{"kind":"move","x":42,"y":18}]"#;
        assert_eq!(input_batch(moves, false, !buttons.held.is_empty()).unwrap().len(), 1);
        assert!(input_batch(b"[]", true, !buttons.held.is_empty()).is_none());
        buttons.release(&mut send);
        buttons.release(&mut send);
        assert_eq!(flags, [MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP]);
        assert!(buttons.held.is_empty());
    }

    #[test]
    fn disconnect_retries_the_original_physical_button_after_failed_release() {
        let mut buttons = MouseButtons::default();
        buttons.event(2, true, true, |flag| {
            assert_eq!(flag, MOUSEEVENTF_LEFTDOWN);
            true
        });
        buttons.event(2, false, false, |flag| {
            assert_eq!(flag, MOUSEEVENTF_LEFTUP);
            false
        });
        let mut flags = Vec::new();
        buttons.release(|flag| {
            flags.push(flag);
            false
        });
        buttons.release(|flag| {
            flags.push(flag);
            true
        });
        buttons.release(|_| panic!("already released"));
        assert_eq!(flags, [MOUSEEVENTF_LEFTUP, MOUSEEVENTF_LEFTUP]);
        assert!(buttons.held.is_empty());
    }
}

#[cfg(test)]
mod input_batch_tests {
    use super::{code, input_batch, is_extended_key, is_lock_chord, keyboard_input, write_line_to};
    use std::collections::HashSet;
    use std::io::{self, Write};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    };

    struct BrokenPipeWriter;
    impl Write for BrokenPipeWriter {
        fn write(&mut self, _buf: &[u8]) -> io::Result<usize> {
            Err(io::Error::from(io::ErrorKind::BrokenPipe))
        }
        fn flush(&mut self) -> io::Result<()> {
            Err(io::Error::from(io::ErrorKind::BrokenPipe))
        }
    }

    #[test]
    fn only_an_idle_heartbeat_can_cross_an_input_desktop_change() {
        assert_eq!(input_batch(b"[]\n", true, false), Some(vec![]));
        assert_eq!(input_batch(b"[]\n", true, true), None);
        assert_eq!(input_batch(b"[{\"kind\":\"release\"}]\n", true, false), None);
        let key = br#"[{"kind":"key","code":"KeyA","down":true}]"#;
        assert_eq!(input_batch(key, true, false), None);
        assert_eq!(input_batch(key, false, false).unwrap().len(), 1);
    }

    #[test]
    fn write_line_returns_false_instead_of_panicking_on_broken_pipe() {
        let mut writer = BrokenPipeWriter;
        assert!(!write_line_to(&mut writer, "ok"));
        let mut out = Vec::new();
        assert!(write_line_to(&mut out, "ok"));
        assert_eq!(out, b"ok\n");
    }

    #[test]
    fn detects_only_clean_win_l_chord_for_lock() {
        for win in [0x5b, 0x5c] {
            let mut keys = HashSet::new();
            keys.insert(win);
            assert!(is_lock_chord(&keys, b'L' as u16, true));
            assert!(!is_lock_chord(&keys, b'L' as u16, false));
            assert!(!is_lock_chord(&keys, b'D' as u16, true));
            for modifier in [0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5] {
                keys.insert(modifier);
                assert!(!is_lock_chord(&keys, b'L' as u16, true));
                keys.remove(&modifier);
            }
        }
        let keys = HashSet::new();
        assert!(!is_lock_chord(&keys, b'L' as u16, true));
    }

    #[test]
    fn maps_extended_keys_and_populates_hardware_scan_codes() {
        assert_eq!(code("CapsLock"), Some(0x14));
        assert_eq!(code("ShiftRight"), Some(0xa1));
        assert_eq!(code("ControlRight"), Some(0xa3));
        assert_eq!(code("AltRight"), Some(0xa5));
        assert_eq!(code("MetaRight"), Some(0x5c));
        assert!(is_extended_key(0x5b));
        assert!(is_extended_key(0x5c));
        assert!(is_extended_key(0xa3));
        assert!(is_extended_key(0xa5));
        assert!(!is_extended_key(0x41));
        let win_down = keyboard_input(0x5b, true, false, 0x5b);
        unsafe {
            assert_eq!(win_down.Anonymous.ki.wVk, 0x5b);
            assert_eq!(win_down.Anonymous.ki.wScan, 0x5b);
            assert_eq!(win_down.Anonymous.ki.dwFlags, KEYEVENTF_EXTENDEDKEY);
        }
        let letter_up = keyboard_input(0x46, false, false, 0x21);
        unsafe {
            assert_eq!(letter_up.Anonymous.ki.wVk, 0x46);
            assert_eq!(letter_up.Anonymous.ki.wScan, 0x21);
            assert_eq!(letter_up.Anonymous.ki.dwFlags, KEYEVENTF_KEYUP);
        }
        let unicode = keyboard_input(0x4f60, true, true, 0x4f60);
        unsafe {
            assert_eq!(unicode.Anonymous.ki.wVk, 0);
            assert_eq!(unicode.Anonymous.ki.wScan, 0x4f60);
            assert_eq!(unicode.Anonymous.ki.dwFlags, KEYEVENTF_UNICODE);
        }
    }
}
