use windows::{
    core::Interface,
    Win32::{System::Com::*, UI::Accessibility::*},
};

pub enum SelectionError {
    Unavailable,
    Protected,
    TooLong,
}

pub fn read(_portable: bool) -> Result<String, SelectionError> {
    unsafe {
        require_normal_desktop().map_err(|_| SelectionError::Unavailable)?;
        CoInitializeEx(None, COINIT_MULTITHREADED)
            .ok()
            .map_err(|_| SelectionError::Unavailable)?;
        struct Com;
        impl Drop for Com {
            fn drop(&mut self) {
                unsafe {
                    CoUninitialize();
                }
            }
        }
        let _com = Com;
        let automation: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                .map_err(|_| SelectionError::Unavailable)?;
        let Ok(element) = automation.GetFocusedElement() else {
            require_normal_desktop().map_err(|_| SelectionError::Unavailable)?;
            return Ok(String::new());
        };
        if element
            .CurrentIsPassword()
            .map_err(|_| SelectionError::Unavailable)?
            .as_bool()
        {
            return Err(SelectionError::Protected);
        }
        let text = match element.GetCurrentPattern(UIA_TextPatternId) {
            Ok(pattern) => {
                let pattern: IUIAutomationTextPattern = pattern
                    .cast()
                    .map_err(|_| SelectionError::Unavailable)?;
                match pattern.GetSelection() {
                    Ok(selection) => {
                        let count = selection.Length().unwrap_or(0);
                        if count == 1 {
                            selection
                                .GetElement(0)
                                .and_then(|item| item.GetText(16385))
                                .map(|value| value.to_string())
                                .unwrap_or_default()
                        } else {
                            String::new()
                        }
                    }
                    Err(_) => String::new(),
                }
            }
            Err(_) => String::new(),
        };
        if text.encode_utf16().count() > 16384 {
            return Err(SelectionError::TooLong);
        }
        require_normal_desktop().map_err(|_| SelectionError::Unavailable)?;
        if !text.is_empty() {
            let focused = automation
                .GetFocusedElement()
                .map_err(|_| SelectionError::Unavailable)?;
            if !automation
                .CompareElements(&element, &focused)
                .map_err(|_| SelectionError::Unavailable)?
                .as_bool()
            {
                return Err(SelectionError::Unavailable);
            }
            if element
                .CurrentIsPassword()
                .map_err(|_| SelectionError::Unavailable)?
                .as_bool()
            {
                return Err(SelectionError::Protected);
            }
        }
        Ok(text)
    }
}

pub(super) fn require_normal_desktop() -> windows::core::Result<()> {
    unsafe {
        use windows_sys::Win32::System::StationsAndDesktops::*;
        let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if desktop.is_null() {
            return Err(windows::core::Error::from_win32());
        }
        let mut name = [0u16; 256];
        let mut needed = 0;
        let ok = GetUserObjectInformationW(
            desktop,
            UOI_NAME,
            name.as_mut_ptr().cast(),
            512,
            &mut needed,
        );
        CloseDesktop(desktop);
        let length = name.iter().position(|c| *c == 0).unwrap_or(name.len());
        if ok == 0 || String::from_utf16_lossy(&name[..length]) != "Default" {
            return Err(windows::core::Error::from_win32());
        }
        Ok(())
    }
}
