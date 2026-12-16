use windows::{
    core::{Interface, Result},
    Win32::{
        Foundation::POINT,
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_MULTITHREADED,
        },
        UI::Accessibility::{
            CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern,
            UIA_EditControlTypeId, UIA_ValuePatternId,
        },
    },
};
use windows_sys::Win32::UI::{
    HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2},
    WindowsAndMessaging::{GetAncestor, GetForegroundWindow, WindowFromPoint, GA_ROOT},
};

fn writable(element: &IUIAutomationElement) -> Result<bool> {
    unsafe {
        if element.CurrentControlType()? != UIA_EditControlTypeId
            || !element.CurrentIsEnabled()?.as_bool()
            || element.CurrentIsOffscreen()?.as_bool()
            || element.CurrentIsPassword()?.as_bool()
        {
            return Ok(false);
        }
        let value: IUIAutomationValuePattern =
            element.GetCurrentPattern(UIA_ValuePatternId)?.cast()?;
        Ok(!value.CurrentIsReadOnly()?.as_bool())
    }
}

fn hit(automation: &IUIAutomation, point: POINT) -> Result<bool> {
    unsafe {
        let location = windows_sys::Win32::Foundation::POINT {
            x: point.x,
            y: point.y,
        };
        let window = WindowFromPoint(location);
        let front = GetForegroundWindow();
        if window.is_null() || front.is_null() || GetAncestor(window, GA_ROOT) != front {
            return Ok(false);
        }
        let element = automation.ElementFromPoint(point)?;
        if !element.CurrentHasKeyboardFocus()?.as_bool() || !writable(&element)? {
            return Ok(false);
        }
        if WindowFromPoint(location) != window || GetForegroundWindow() != front {
            return Ok(false);
        }
        let latest = automation.ElementFromPoint(point)?;
        Ok(automation.CompareElements(&element, &latest)?.as_bool()
            && writable(&latest)?
            && latest.CurrentHasKeyboardFocus()?.as_bool()
            && WindowFromPoint(location) == window
            && GetForegroundWindow() == front)
    }
}

fn query<T>(
    point: Option<POINT>,
    mut require_normal: impl FnMut() -> Result<()>,
    initialize: impl FnOnce() -> Result<T>,
    inspect: impl FnOnce(&T, POINT) -> Result<bool>,
) -> Result<bool> {
    let Some(point) = point else {
        return initialize().map(|_| true);
    };
    require_normal()?;
    let automation = initialize()?;
    let result = inspect(&automation, point)?;
    require_normal()?;
    Ok(result)
}

pub fn run(check: bool) -> bool {
    let mut args = std::env::args().skip(2);
    let point = if check {
        None
    } else {
        let Some(x) = args.next().and_then(|s| s.parse::<i32>().ok()) else {
            return false;
        };
        let Some(y) = args.next().and_then(|s| s.parse::<i32>().ok()) else {
            return false;
        };
        Some(POINT { x, y })
    };
    if args.next().is_some() {
        return false;
    }
    unsafe {
        if SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) == 0
            || CoInitializeEx(None, COINIT_MULTITHREADED).is_err()
        {
            return false;
        }
        let result = query(
            point,
            super::selection::require_normal_desktop,
            || CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER),
            hit,
        )
        .unwrap_or(false);
        CoUninitialize();
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::E_ACCESSDENIED;

    #[test]
    fn capability_only_initializes_automation() {
        let guard = || panic!("unexpected desktop check");
        let hit = |_: &(), _: POINT| panic!("unexpected point query");
        assert!(query(None, guard, || Ok(()), hit).unwrap());
        assert!(query(None, guard, || Err(E_ACCESSDENIED.into()), hit).is_err());
    }

    #[test]
    fn point_requires_a_normal_desktop_before_and_after_inspection() {
        let point = Some(POINT { x: 0, y: 0 });
        let denied = || Err(E_ACCESSDENIED.into());
        assert!(query(point, denied, || panic!(), |_: &(), _| panic!()).is_err());
        let mut checks = 0;
        let guard = || {
            checks += 1;
            if checks == 1 { Ok(()) } else { denied() }
        };
        assert!(query(point, guard, || Ok(()), |_, _| Ok(true)).is_err());
        assert_eq!(checks, 2);
        assert!(query(point, || Ok(()), || Ok(()), |_, _| Ok(true)).unwrap());
    }
}
