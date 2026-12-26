use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::System::StationsAndDesktops::*;

pub struct InputDesktop {
    handle: HDESK,
    original: HDESK,
    name: Vec<u16>,
}

impl InputDesktop {
    pub fn new() -> Self {
        Self {
            handle: std::ptr::null_mut(),
            original: unsafe {
                GetThreadDesktop(windows_sys::Win32::System::Threading::GetCurrentThreadId())
            },
            name: Vec::new(),
        }
    }

    pub fn bind(&mut self) -> Result<bool, u32> {
        unsafe {
            let next = OpenInputDesktop(
                0,
                0,
                DESKTOP_READOBJECTS
                    | DESKTOP_WRITEOBJECTS
                    | DESKTOP_SWITCHDESKTOP
                    | DESKTOP_JOURNALPLAYBACK,
            );
            if next.is_null() {
                return Err(GetLastError());
            }
            let mut name = vec![0u16; 256];
            let mut needed = 0;
            if GetUserObjectInformationW(
                next,
                UOI_NAME,
                name.as_mut_ptr().cast(),
                (name.len() * 2) as u32,
                &mut needed,
            ) == 0
            {
                let status = GetLastError();
                CloseDesktop(next);
                return Err(status);
            }
            name.truncate((needed as usize / 2).min(name.len()));
            if !self.handle.is_null() && name == self.name {
                CloseDesktop(next);
                return Ok(false);
            }
            if SetThreadDesktop(next) == 0 {
                let status = GetLastError();
                CloseDesktop(next);
                return Err(status);
            }
            let changed = !self.handle.is_null();
            if changed {
                CloseDesktop(self.handle);
            }
            self.handle = next;
            self.name = name;
            Ok(changed)
        }
    }
}

impl Drop for InputDesktop {
    fn drop(&mut self) {
        unsafe {
            if !self.handle.is_null() && SetThreadDesktop(self.original) != 0 {
                CloseDesktop(self.handle);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::InputDesktop;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;

    fn accepts_zero_movement() -> bool {
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: 0,
                    dwFlags: MOUSEEVENTF_MOVE,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) == 1 }
    }

    #[test]
    fn binding_and_rechecking_preserve_input_access() {
        assert!(
            accepts_zero_movement(),
            "requires an interactive Windows desktop"
        );
        {
            let mut desktop = InputDesktop::new();
            assert_eq!(desktop.bind(), Ok(false));
            assert!(
                accepts_zero_movement(),
                "binding must retain SendInput access"
            );
            assert_eq!(desktop.bind(), Ok(false));
            assert!(
                accepts_zero_movement(),
                "rechecking must retain SendInput access"
            );
        }
        assert!(
            accepts_zero_movement(),
            "drop must restore the original desktop"
        );
    }
}

pub fn locked() -> Option<bool> {
    use windows_sys::Win32::System::RemoteDesktop::*;
    unsafe {
        let mut data = std::mem::MaybeUninit::<*mut u16>::uninit();
        let mut size = std::mem::MaybeUninit::<u32>::uninit();
        if WTSQuerySessionInformationW(std::ptr::null_mut(), u32::MAX, WTSSessionInfoEx,
                                      data.as_mut_ptr(), size.as_mut_ptr()) == 0 { return None; }
        let data = data.assume_init();
        let size = size.assume_init();
        let result = if !data.is_null() && size as usize >= std::mem::size_of::<WTSINFOEXW>() {
            let info = std::ptr::read_unaligned(data as *const WTSINFOEXW);
            if info.Level == 1 {
                match info.Data.WTSInfoExLevel1.SessionFlags as u32 {
                    WTS_SESSIONSTATE_LOCK => Some(true),
                    WTS_SESSIONSTATE_UNLOCK => Some(false),
                    _ => None,
                }
            } else { None }
        } else { None };
        WTSFreeMemory(data.cast());
        result
    }
}

pub fn lock() -> bool {
    use windows_sys::Win32::System::Shutdown::LockWorkStation;
    if locked() == Some(true) { return true; }
    if unsafe { LockWorkStation() } == 0 { return false; }
    for _ in 0..30 {
        if locked() == Some(true) { return true; }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    false
}

pub fn lock_now() -> bool {
    use windows_sys::Win32::System::Shutdown::LockWorkStation;
    if !user_desktop_active() || locked() == Some(true) {
        return false;
    }
    unsafe { LockWorkStation() != 0 }
}

pub fn user_desktop_active() -> bool {
    unsafe {
        let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if desktop.is_null() { return false; }
        let mut name = [0u16; 256];
        let mut needed = 0;
        let ok = GetUserObjectInformationW(desktop, UOI_NAME, name.as_mut_ptr().cast(), 512, &mut needed);
        CloseDesktop(desktop);
        let length = name.iter().position(|c| *c == 0).unwrap_or(name.len());
        ok != 0 && String::from_utf16_lossy(&name[..length]) == "Default"
    }
}
