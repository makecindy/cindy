#[cfg(any(windows, test))]
mod keys;
#[cfg(any(windows, test))]
mod press;

#[cfg(not(windows))]
fn main() {
    eprintln!("This helper is only supported on Windows.");
    std::process::exit(2);
}

#[cfg(windows)]
mod windows_listener {
    use std::io::{self, Write};
    use std::sync::atomic::{AtomicU32, AtomicU64, AtomicU8, Ordering};

    use crate::keys::{
        modifier_bit, modifier_groups, other_key_slot, parse_accelerator, seed_other_key_slots,
    };
    use crate::press::{
        initial_target_press, on_foreign_keydown, on_target_keydown, on_target_keyup, TargetPress,
    };

    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_LCONTROL, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_RCONTROL, VK_RMENU,
        VK_RSHIFT, VK_RWIN,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, GetMessageW, SetWindowsHookExW, UnhookWindowsHookEx, HC_ACTION,
        KBDLLHOOKSTRUCT, MSG, WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    static TARGET_VK: AtomicU32 = AtomicU32::new(0);
    static REQUIRED_GROUPS: AtomicU32 = AtomicU32::new(0);
    static MODIFIERS_DOWN: AtomicU32 = AtomicU32::new(0);
    static OTHER_KEYS: [AtomicU64; 4] = [
        AtomicU64::new(0),
        AtomicU64::new(0),
        AtomicU64::new(0),
        AtomicU64::new(0),
    ];
    static TARGET_PRESS: AtomicU8 = AtomicU8::new(TargetPress::Idle as u8);

    pub fn run() -> i32 {
        let Some((target_vk, required)) = std::env::args()
            .nth(1)
            .as_deref()
            .and_then(parse_accelerator)
        else {
            emit_error("Expected a supported shortcut accelerator.");
            return 2;
        };
        REQUIRED_GROUPS.store(required, Ordering::Relaxed);
        TARGET_VK.store(target_vk, Ordering::Relaxed);
        MODIFIERS_DOWN.store(seed_modifier_state(), Ordering::Relaxed);
        seed_other_key_state(target_vk);
        let target_already_down = unsafe { GetAsyncKeyState(target_vk as i32) } < 0;
        TARGET_PRESS.store(
            initial_target_press(target_already_down) as u8,
            Ordering::Relaxed,
        );

        let module = unsafe { GetModuleHandleW(std::ptr::null()) };
        if module.is_null() {
            emit_error("Could not resolve the Windows function key listener module.");
            return 3;
        }
        let hook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), module, 0) };
        if hook.is_null() {
            emit_error("Could not install the Windows keyboard listener.");
            return 3;
        }

        emit_line("{\"type\":\"ready\"}");
        let mut message: MSG = unsafe { std::mem::zeroed() };
        while unsafe { GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) } > 0 {}

        unsafe { UnhookWindowsHookEx(hook) };
        0
    }

    unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code != HC_ACTION as i32 {
            return CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam);
        }

        let event = &*(lparam as *const KBDLLHOOKSTRUCT);
        if handle_key(event.vkCode, wparam as u32, emit_pressed, emit_canceled) {
            return 1;
        }
        CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
    }

    fn handle_key(
        vk: u32,
        message: u32,
        mut emit_pressed: impl FnMut(bool),
        emit_canceled: impl FnOnce(),
    ) -> bool {
        let target_vk = TARGET_VK.load(Ordering::Relaxed);
        let key_down = message == WM_KEYDOWN || message == WM_SYSKEYDOWN;
        let key_up = message == WM_KEYUP || message == WM_SYSKEYUP;
        let modifier_bit = modifier_bit(vk);

        if modifier_bit != 0 {
            if key_down {
                MODIFIERS_DOWN.fetch_or(modifier_bit, Ordering::Relaxed);
            } else if key_up {
                MODIFIERS_DOWN.fetch_and(!modifier_bit, Ordering::Relaxed);
            }
        } else if vk != target_vk {
            if key_down {
                set_other_key(vk, true);
            } else if key_up {
                set_other_key(vk, false);
            }
        }

        let groups = modifier_groups(MODIFIERS_DOWN.load(Ordering::Relaxed));
        let exact_modifiers = groups == REQUIRED_GROUPS.load(Ordering::Relaxed);
        if key_up
            && modifier_bit != 0
            && !exact_modifiers
            && TARGET_PRESS.load(Ordering::Relaxed) == TargetPress::Active as u8
        {
            TARGET_PRESS.store(TargetPress::Released as u8, Ordering::Relaxed);
            emit_pressed(false);
        }
        if key_down && vk != target_vk && (modifier_bit == 0 || !exact_modifiers) {
            let current = TargetPress::from_u8(TARGET_PRESS.load(Ordering::Relaxed));
            let effect = on_foreign_keydown(current);
            TARGET_PRESS.store(effect.next as u8, Ordering::Relaxed);
            if effect.emit_canceled {
                emit_canceled();
            }
        }

        if vk == target_vk {
            let current = TargetPress::from_u8(TARGET_PRESS.load(Ordering::Relaxed));
            if key_down {
                let exact_chord = exact_modifiers && !any_other_key_down();
                let effect = on_target_keydown(current, exact_chord);
                TARGET_PRESS.store(effect.next as u8, Ordering::Relaxed);
                if let Some(pressed) = effect.emit_pressed {
                    emit_pressed(pressed);
                }
                if effect.swallow {
                    return true;
                }
            }
            if key_up {
                let effect = on_target_keyup(current);
                TARGET_PRESS.store(effect.next as u8, Ordering::Relaxed);
                if let Some(pressed) = effect.emit_pressed {
                    emit_pressed(pressed);
                }
                if effect.swallow {
                    return true;
                }
            }
        }

        false
    }

    #[test]
    fn ctrl_shift_space_ends_on_first_release_and_leaves_plain_space_alone() {
        let (target, required) = parse_accelerator("Ctrl+Shift+Space").unwrap();
        TARGET_VK.store(target, Ordering::Relaxed);
        REQUIRED_GROUPS.store(required, Ordering::Relaxed);
        for first_release in [target, VK_LCONTROL as u32, VK_RSHIFT as u32] {
            let mut presses = Vec::new();
            let mut key = |vk, message| {
                handle_key(
                    vk,
                    message,
                    |p| presses.push(p),
                    || panic!("unexpected cancellation"),
                )
            };
            assert!(!key(target, WM_KEYDOWN));
            assert!(!key(target, WM_KEYUP));
            assert!(presses.is_empty());
            let mut key = |vk, message| {
                handle_key(
                    vk,
                    message,
                    |p| presses.push(p),
                    || panic!("unexpected cancellation"),
                )
            };
            assert!(!key(VK_LCONTROL as u32, WM_KEYDOWN));
            assert!(!key(VK_RSHIFT as u32, WM_KEYDOWN));
            assert!(key(target, WM_KEYDOWN));
            assert!(key(target, WM_KEYDOWN));
            assert_eq!(key(first_release, WM_KEYUP), first_release == target);
            assert_eq!(presses, [true, false]);
            for vk in [target, VK_LCONTROL as u32, VK_RSHIFT as u32] {
                if vk != first_release {
                    if vk == target {
                        assert!(handle_key(
                            vk,
                            WM_KEYDOWN,
                            |_| panic!("unexpected repeat"),
                            || panic!()
                        ));
                    }
                    assert_eq!(
                        handle_key(vk, WM_KEYUP, |_| panic!("duplicate release"), || panic!()),
                        vk == target
                    );
                }
            }
        }
    }

    fn set_other_key(vk: u32, down: bool) {
        let Some((index, bit)) = other_key_slot(vk) else {
            return;
        };
        if down {
            OTHER_KEYS[index].fetch_or(bit, Ordering::Relaxed);
        } else {
            OTHER_KEYS[index].fetch_and(!bit, Ordering::Relaxed);
        }
    }

    fn any_other_key_down() -> bool {
        OTHER_KEYS
            .iter()
            .any(|slot| slot.load(Ordering::Relaxed) != 0)
    }

    fn seed_other_key_state(target_vk: u32) {
        let slots =
            seed_other_key_slots(target_vk, |vk| unsafe { GetAsyncKeyState(vk as i32) } < 0);
        for (index, value) in slots.iter().enumerate() {
            OTHER_KEYS[index].store(*value, Ordering::Relaxed);
        }
    }

    fn seed_modifier_state() -> u32 {
        [
            VK_LSHIFT,
            VK_RSHIFT,
            VK_LCONTROL,
            VK_RCONTROL,
            VK_LMENU,
            VK_RMENU,
            VK_LWIN,
            VK_RWIN,
        ]
        .into_iter()
        .fold(0, |state, vk| {
            let is_down = unsafe { GetAsyncKeyState(vk as i32) } < 0;
            if is_down {
                state | modifier_bit(vk as u32)
            } else {
                state
            }
        })
    }

    fn emit_pressed(pressed: bool) {
        emit_line(if pressed {
            "{\"type\":\"pressed\",\"pressed\":true}"
        } else {
            "{\"type\":\"pressed\",\"pressed\":false}"
        });
    }

    fn emit_canceled() {
        emit_line("{\"type\":\"canceled\"}");
    }

    fn emit_error(message: &str) {
        let escaped = message.replace('\\', "\\\\").replace('"', "\\\"");
        emit_line(&format!("{{\"type\":\"error\",\"message\":\"{escaped}\"}}"));
    }

    fn emit_line(line: &str) {
        let mut stdout = io::stdout().lock();
        if writeln!(stdout, "{line}").is_err() || stdout.flush().is_err() {
            std::process::exit(0);
        }
    }
}

#[cfg(windows)]
fn main() {
    std::process::exit(windows_listener::run());
}
