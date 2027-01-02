use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
mod audio_mute;
mod deep_link;
pub use audio_mute::{
    get_system_output_muted, mute_system_output_and_read_previous, set_system_output_muted,
};
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{BOOL, HWND, POINT, RECT, RPC_E_CHANGED_MODE},
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
                COINIT_APARTMENTTHREADED,
            },
            Threading::GetCurrentProcessId,
        },
        Graphics::{
            Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE},
            Gdi::{GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        },
        UI::{
            Shell::{ITaskbarList3, TaskbarList},
            WindowsAndMessaging::{
                CreateIconFromResourceEx, DestroyIcon, GetWindowThreadProcessId, IsWindow,
                RegisterWindowMessageW, GetCursorPos, GetWindowRect, SetWindowPos, HICON, LR_DEFAULTCOLOR,
                SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
            },
        },
    },
};

fn failure(error: impl std::fmt::Display) -> napi::Error {
    napi::Error::from_reason(format!("Windows taskbar: {error}"))
}

#[napi]
pub fn read_browser_manifest(key: String) -> napi::Result<Option<String>> {
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS, ERROR_UNSUPPORTED_TYPE};
    use windows_sys::Win32::System::Environment::ExpandEnvironmentStringsW;
    use windows_sys::Win32::System::Registry::{
        RegGetValueW, HKEY_CURRENT_USER, REG_EXPAND_SZ, RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    };
    let unsafe_path = || napi::Error::from_reason("NATIVE_PATH_UNSAFE");
    let key = key.strip_prefix("HKCU\\").filter(|key| !key.contains('\0'))
        .ok_or_else(unsafe_path)?;
    let wide: Vec<u16> = key.encode_utf16().chain(Some(0)).collect();
    let mut buffer = vec![0u16; 32768];
    let mut bytes = (buffer.len() * 2) as u32;
    let mut kind = 0;
    let status = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, wide.as_ptr(), std::ptr::null(),
            RRF_NOEXPAND | RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ, &mut kind, buffer.as_mut_ptr().cast(), &mut bytes)
    };
    match status {
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => Ok(None),
        ERROR_MORE_DATA | ERROR_UNSUPPORTED_TYPE => Err(unsafe_path()),
        ERROR_SUCCESS => {
            let raw = buffer.get(..(bytes / 2) as usize)
                .and_then(|data| data.strip_suffix(&[0]))
                .filter(|data| bytes % 2 == 0 && !data.is_empty() && !data.contains(&0))
                .ok_or_else(unsafe_path)?;
            let mut expanded;
            let contents = if kind == REG_EXPAND_SZ {
                expanded = vec![0u16; 32768];
                let length = unsafe {
                    ExpandEnvironmentStringsW(buffer.as_ptr(), expanded.as_mut_ptr(), expanded.len() as u32)
                };
                if length == 0 {
                    return Err(napi::Error::from_reason("Registry path expansion failed"));
                }
                if length == 1 || length as usize > expanded.len() {
                    return Err(unsafe_path());
                }
                &expanded[..length as usize - 1]
            } else {
                raw
            };
            String::from_utf16(contents).map(Some)
                .map_err(|_| unsafe_path())
        }
        _ => Err(napi::Error::from_reason(format!("Registry read failed ({status})"))),
    }
}

pub(crate) struct Apartment(bool);
impl Apartment {
    pub(crate) fn enter() -> windows::core::Result<Self> {
        let initialized = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        if initialized.is_err() && initialized != RPC_E_CHANGED_MODE {
            return Err(windows::core::Error::from(initialized));
        }
        Ok(Self(initialized.is_ok()))
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

struct Icon(HICON);
impl Drop for Icon {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _ = unsafe { DestroyIcon(self.0) };
        }
    }
}

fn window_from_bytes(bytes: &[u8]) -> napi::Result<HWND> {
    let handle: [u8; std::mem::size_of::<usize>()] = bytes
        .try_into()
        .map_err(|_| failure("invalid window handle"))?;
    let window = HWND(usize::from_le_bytes(handle) as *mut _);
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(window, Some(&mut pid));
        if !IsWindow(window).as_bool() || pid != GetCurrentProcessId() {
            return Err(failure("window is not owned by this process"));
        }
    }
    Ok(window)
}

fn png_size(bytes: &[u8]) -> napi::Result<i32> {
    if bytes.len() < 24 || bytes.len() > 128 * 1024 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err(failure("invalid badge PNG"));
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    if width != height || !(16..=128).contains(&width) {
        return Err(failure("invalid badge dimensions"));
    }
    Ok(width as i32)
}

fn icon_from_png(bytes: &[u8]) -> napi::Result<Icon> {
    let size = png_size(bytes)?;
    unsafe { CreateIconFromResourceEx(bytes, true, 0x00030000, size, size, LR_DEFAULTCOLOR) }
        .map(Icon)
        .map_err(failure)
}

fn primary_button_is_down() -> bool {
    use windows::Win32::UI::{
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON},
        WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON},
    };
    unsafe {
        let button = if GetSystemMetrics(SM_SWAPBUTTON) != 0 { VK_RBUTTON } else { VK_LBUTTON };
        GetAsyncKeyState(button.0 as i32) < 0
    }
}

unsafe extern "system" fn start_drag_message(
    window: HWND, message: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    id: usize, drag_message: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::{
        Foundation::{LPARAM, LRESULT, WPARAM},
        UI::{
            Input::KeyboardAndMouse::ReleaseCapture,
            Shell::{DefSubclassProc, RemoveWindowSubclass},
            WindowsAndMessaging::{DefWindowProcW, GetForegroundWindow, IsWindowVisible, IsZoomed,
                HTCAPTION, WM_NCDESTROY, WM_NCLBUTTONDOWN},
        },
    };
    if message as usize == drag_message || message == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(window, Some(start_drag_message), id);
    }
    if message as usize == drag_message {
        if GetForegroundWindow() == window && IsWindowVisible(window).as_bool()
            && !IsZoomed(window).as_bool() && primary_button_is_down() {
            let mut cursor = POINT::default();
            if GetCursorPos(&mut cursor).is_ok() {
                let _ = ReleaseCapture();
                let point = (cursor.x as u16 as u32) | ((cursor.y as u16 as u32) << 16);
                DefWindowProcW(window, WM_NCLBUTTONDOWN, WPARAM(HTCAPTION as usize), LPARAM(point as isize));
            }
        }
        return LRESULT(0);
    }
    DefSubclassProc(window, message, wparam, lparam)
}

#[napi]
pub fn start_window_drag(handle: Buffer) -> bool {
    use windows::Win32::{
        Foundation::{LPARAM, WPARAM},
        System::Threading::GetCurrentThreadId,
        UI::{Shell::{RemoveWindowSubclass, SetWindowSubclass}, WindowsAndMessaging::PostMessageW},
    };
    let Ok(window) = window_from_bytes(&handle) else { return false; };
    if !primary_button_is_down() { return false; }
    unsafe {
        if GetWindowThreadProcessId(window, None) != GetCurrentThreadId() { return false; }
        let message = RegisterWindowMessageW(w!("Cindy.TaskTitle.NativeWindowDrag"));
        let id = start_drag_message as *const () as usize;
        if message == 0 || !SetWindowSubclass(window, Some(start_drag_message), id, message as usize).as_bool() {
            return false;
        }
        if PostMessageW(window, message, WPARAM(0), LPARAM(0)).is_err() {
            let _ = RemoveWindowSubclass(window, Some(start_drag_message), id);
            return false;
        }
    }
    true
}

#[napi]
pub fn taskbar_button_created_message() -> u32 {
    unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) }
}

#[napi]
pub fn set_overlay_icon(
    handle: Buffer,
    png: Option<Buffer>,
    description: String,
) -> napi::Result<()> {
    let window = window_from_bytes(&handle)?;
    if description.len() > 4096 || description.contains('\0') {
        return Err(failure("invalid badge description"));
    }
    let icon = match png {
        Some(bytes) => icon_from_png(&bytes)?,
        None => Icon(HICON::default()),
    };
    let description: Vec<u16> = description.encode_utf16().chain(Some(0)).collect();
    unsafe {
        let _apartment = Apartment::enter().map_err(failure)?;
        let taskbar: ITaskbarList3 =
            CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER).map_err(failure)?;
        taskbar.HrInit().map_err(failure)?;
        taskbar
            .SetOverlayIcon(window, icon.0, PCWSTR(description.as_ptr()))
            .map_err(failure)
    }
}

#[napi(object)]
pub struct WindowDragOffset {
    pub x: i32,
    pub y: i32,
}

#[napi]
pub fn window_drag_offset(handle: Buffer) -> napi::Result<WindowDragOffset> {
    let window = window_from_bytes(&handle)?;
    let mut cursor = POINT::default();
    let mut bounds = RECT::default();
    unsafe {
        GetCursorPos(&mut cursor).map_err(failure)?;
        GetWindowRect(window, &mut bounds).map_err(failure)?;
    }
    Ok(WindowDragOffset { x: cursor.x - bounds.left, y: cursor.y - bounds.top })
}

#[napi]
pub fn move_window_at_cursor(handle: Buffer, offset_x: i32, offset_y: i32) -> bool {
    let Ok(window) = window_from_bytes(&handle) else { return false; };
    follow_cursor(window, offset_x, offset_y)
}

fn follow_cursor(window: HWND, offset_x: i32, offset_y: i32) -> bool {
    let mut cursor = POINT::default();
    unsafe {
        GetCursorPos(&mut cursor).is_ok() && follow_point(window, offset_x, offset_y, cursor)
    }
}

fn follow_point(window: HWND, offset_x: i32, offset_y: i32, cursor: POINT) -> bool {
    let mut bounds = RECT::default();
    unsafe {
        if GetWindowRect(window, &mut bounds).is_err() { return false; }
        let x = cursor.x.saturating_sub(offset_x);
        let mut y = cursor.y.saturating_sub(offset_y);
        let monitor = MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if GetMonitorInfoW(monitor, &mut info).as_bool() {
            y = y.max(info.rcWork.top);
        }
        if x == bounds.left && y == bounds.top { return true; }
        SetWindowPos(window, HWND::default(), x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE).is_ok()
    }
}

thread_local! {
    static REMOTE_DRAG: std::cell::Cell<Option<(HWND, i32, i32)>> = const { std::cell::Cell::new(None) };
}

fn end_remote_drag(window: HWND) {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetCapture, ReleaseCapture};
    if REMOTE_DRAG.get().is_some_and(|(active, _, _)| active == window) {
        REMOTE_DRAG.set(None);
        unsafe {
            if GetCapture() == window {
                let _ = ReleaseCapture();
            }
        }
    }
}

unsafe extern "system" fn remote_caption(
    window: HWND, message: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    id: usize, _: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::{
        Foundation::LRESULT,
        UI::{
            Input::KeyboardAndMouse::{GetCapture, SetCapture},
            Shell::{DefSubclassProc, RemoveWindowSubclass},
            WindowsAndMessaging::{HTCAPTION, IsZoomed, SC_MOVE, WM_CANCELMODE, WM_CAPTURECHANGED,
                WM_LBUTTONUP, WM_MOUSEMOVE, WM_NCDESTROY, WM_SYSCOMMAND},
        },
    };
    if message == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(window, Some(remote_caption), id);
        end_remote_drag(window);
    } else if message == WM_SYSCOMMAND && wparam.0 == (SC_MOVE | HTCAPTION) as usize {
        let mut bounds = RECT::default();
        let mut cursor = POINT::default();
        if !IsZoomed(window).as_bool() && primary_button_is_down()
            && GetWindowRect(window, &mut bounds).is_ok() && GetCursorPos(&mut cursor).is_ok()
        {
            let _ = SetCapture(window);
            if GetCapture() == window {
                REMOTE_DRAG.set(Some((window, cursor.x - bounds.left, cursor.y - bounds.top)));
                return LRESULT(0);
            }
        }
    } else if let Some((_, x, y)) = REMOTE_DRAG.get().filter(|(active, _, _)| *active == window) {
        match message {
            WM_MOUSEMOVE => {
                if GetCapture() != window || (primary_button_is_down() && !follow_cursor(window, x, y)) {
                    end_remote_drag(window);
                }
                return LRESULT(0);
            }
            WM_LBUTTONUP => {
                use windows::Win32::Graphics::Gdi::ClientToScreen;
                let mut point = POINT { x: lparam.0 as i16 as i32, y: (lparam.0 >> 16) as i16 as i32 };
                if GetCapture() == window && ClientToScreen(window, &mut point).as_bool() {
                    follow_point(window, x, y, point);
                }
                end_remote_drag(window);
                return LRESULT(0);
            }
            WM_CANCELMODE | WM_CAPTURECHANGED => end_remote_drag(window),
            _ => {}
        }
    }
    DefSubclassProc(window, message, wparam, lparam)
}

#[napi]
pub fn set_remote_caption_drag(handle: Buffer, enabled: bool, final_point: Option<WindowDragOffset>) -> bool {
    use windows::Win32::{
        System::Threading::GetCurrentThreadId,
        UI::Input::KeyboardAndMouse::GetCapture,
        UI::Shell::{RemoveWindowSubclass, SetWindowSubclass},
    };
    let Ok(window) = window_from_bytes(&handle) else { return false; };
    let id = remote_caption as *const () as usize;
    unsafe {
        if GetWindowThreadProcessId(window, None) != GetCurrentThreadId() { return false; }
        if enabled {
            return SetWindowSubclass(window, Some(remote_caption), id, 0).as_bool();
        }
        if let (Some((active, x, y)), Some(point)) = (REMOTE_DRAG.get(), final_point) {
            if active == window && GetCapture() == window {
                follow_point(window, x, y, POINT { x: point.x, y: point.y });
            }
        }
        end_remote_drag(window);
        RemoveWindowSubclass(window, Some(remote_caption), id).as_bool()
    }
}

#[napi]
pub fn exclude_privacy_mask_from_capture(handle: Buffer) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowDisplayAffinity, SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE,
    };
    let Ok(window) = window_from_bytes(&handle) else { return false; };
    let mut affinity = 0;
    unsafe {
        SetWindowDisplayAffinity(window, WDA_EXCLUDEFROMCAPTURE).is_ok()
            && GetWindowDisplayAffinity(window, &mut affinity).is_ok()
            && affinity == WDA_EXCLUDEFROMCAPTURE.0
    }
}

#[napi]
pub fn set_window_dark_mode(handle: Buffer, dark: bool) -> bool {
    let Ok(window) = window_from_bytes(&handle) else { return false; };
    let value = BOOL::from(dark);
    unsafe {
        DwmSetWindowAttribute(
            window,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&value as *const BOOL).cast(),
            std::mem::size_of::<BOOL>() as u32,
        )
        .is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Graphics::Gdi::{DeleteObject, GetObjectW, BITMAP};
    use windows::Win32::UI::WindowsAndMessaging::{GetIconInfo, ICONINFO};

    const PNG: &[u8] = &[
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 24, 0, 0, 0, 24, 8,
        6, 0, 0, 0, 224, 119, 61, 248, 0, 0, 0, 4, 115, 66, 73, 84, 8, 8, 8, 8, 124, 8, 100, 136,
        0, 0, 0, 1, 115, 82, 71, 66, 0, 174, 206, 28, 233, 0, 0, 0, 39, 73, 68, 65, 84, 72, 137,
        99, 100, 96, 96, 248, 207, 64, 67, 192, 68, 75, 195, 71, 45, 24, 181, 96, 212, 130, 81, 11,
        70, 45, 24, 181, 96, 212, 130, 81, 11, 168, 7, 0, 238, 203, 1, 47, 243, 63, 198, 173, 0, 0,
        0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ];

    #[test]
    fn hicon_keeps_physical_resolution() {
        let icon = icon_from_png(PNG).unwrap();
        let mut info = ICONINFO::default();
        unsafe {
            GetIconInfo(icon.0, &mut info).unwrap();
            let mut bitmap = BITMAP::default();
            let result = GetObjectW(
                info.hbmColor,
                std::mem::size_of::<BITMAP>() as i32,
                Some((&mut bitmap as *mut BITMAP).cast()),
            );
            let _ = DeleteObject(info.hbmColor);
            let _ = DeleteObject(info.hbmMask);
            assert_ne!(result, 0);
            assert_eq!((bitmap.bmWidth, bitmap.bmHeight), (24, 24));
        }
    }

    #[test]
    fn remote_caption_uses_the_release_position_even_without_a_last_move() {
        use windows::Win32::{
            Foundation::{LPARAM, WPARAM},
            UI::{
                Input::KeyboardAndMouse::{GetCapture, SetCapture},
                WindowsAndMessaging::{CreateWindowExW, DestroyWindow, SendMessageW, WM_LBUTTONUP, WS_POPUP},
            },
        };
        unsafe {
            let window = CreateWindowExW(
                Default::default(), w!("STATIC"), w!(""), WS_POPUP, 100, 100, 120, 80,
                None, None, None, None,
            ).unwrap();
            let handle = || Buffer::from((window.0 as usize).to_ne_bytes().to_vec());
            for ack_first in [false, true] {
                let mut before = RECT::default();
                GetWindowRect(window, &mut before).unwrap();
                assert!(set_remote_caption_drag(handle(), true, None));
                let _ = SetCapture(window);
                REMOTE_DRAG.set(Some((window, 25, 12)));
                if !ack_first {
                    SendMessageW(window, WM_LBUTTONUP, WPARAM(0), LPARAM(65 | (12 << 16)));
                    assert!(REMOTE_DRAG.get().is_none());
                }
                assert!(set_remote_caption_drag(handle(), false, Some(WindowDragOffset {
                    x: before.left + 65, y: before.top + 12,
                })));
                let mut after = RECT::default();
                GetWindowRect(window, &mut after).unwrap();
                assert_eq!(after.left, before.left + 40);
                assert_ne!(GetCapture(), window);
                assert!(REMOTE_DRAG.get().is_none());
            }
            DestroyWindow(window).unwrap();
        }
    }

    #[test]
    fn rejects_invalid_dimensions_and_handles() {
        assert!(png_size(&[]).is_err());
        let mut nonsquare = PNG.to_vec();
        nonsquare[23] = 16;
        assert!(png_size(&nonsquare).is_err());
        assert!(window_from_bytes(&[0]).is_err());
        assert!(window_from_bytes(&[0; std::mem::size_of::<usize>()]).is_err());
        assert!(!set_window_dark_mode(Buffer::from(vec![0; std::mem::size_of::<usize>()]), true));
        assert!(!start_window_drag(Buffer::from(vec![0; std::mem::size_of::<usize>()])));
        assert!(!set_remote_caption_drag(Buffer::from(vec![0; std::mem::size_of::<usize>()]), true, None));
    }
}
