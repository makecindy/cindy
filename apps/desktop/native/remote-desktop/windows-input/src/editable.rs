use windows::{
    core::{Interface, Result},
    Win32::{
        Foundation::{E_FAIL, E_NOINTERFACE, E_NOTIMPL, POINT, S_OK},
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_MULTITHREADED,
        },
        UI::Accessibility::{
            CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern,
            UIA_EditControlTypeId, UIA_ValuePatternId, UIA_E_ELEMENTNOTAVAILABLE,
            UIA_E_ELEMENTNOTENABLED, UIA_E_NOTSUPPORTED,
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
        let value: IUIAutomationValuePattern = match element
            .GetCurrentPattern(UIA_ValuePatternId)
            .and_then(|pattern| pattern.cast())
        {
            Err(error) if matches!(error.code(), E_NOINTERFACE | E_NOTIMPL) => return Ok(false),
            result => result?,
        };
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
    if require_normal().is_err() {
        return Ok(false);
    }
    let result = initialize().and_then(|automation| match inspect(&automation, point) {
        Err(error) if error.code() == S_OK => Ok(false),
        Err(error)
            if matches!(
                error.code().0 as u32,
                UIA_E_ELEMENTNOTAVAILABLE | UIA_E_ELEMENTNOTENABLED | UIA_E_NOTSUPPORTED
            ) => Ok(false),
        result => result,
    });
    if require_normal().is_err() {
        return Ok(false);
    }
    result
}

pub fn run(check: bool) -> std::result::Result<bool, ()> {
    let mut args = std::env::args().skip(2);
    let point = if check {
        None
    } else {
        let Some(x) = args.next().and_then(|s| s.parse::<i32>().ok()) else {
            return Ok(false);
        };
        let Some(y) = args.next().and_then(|s| s.parse::<i32>().ok()) else {
            return Ok(false);
        };
        Some(POINT { x, y })
    };
    if args.next().is_some() {
        return Ok(false);
    }
    let mut initialized = false;
    let result = query(
        point,
        super::selection::require_normal_desktop,
        || unsafe {
            if SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) == 0 {
                return Err(E_FAIL.into());
            }
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            initialized = true;
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
        },
        hit,
    )
    .map_err(|_| ());
    if initialized {
        unsafe { CoUninitialize() };
    }
    result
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
    fn point_distinguishes_missing_elements_from_initialization_and_provider_failures() {
        let point = Some(POINT { x: 1, y: 2 });
        let inspect = |error| query(point, || Ok(()), || Ok(()), |_, _| Err(error));
        assert!(!inspect(windows::core::Error::empty()).unwrap());
        for code in [
            UIA_E_ELEMENTNOTAVAILABLE,
            UIA_E_ELEMENTNOTENABLED,
            UIA_E_NOTSUPPORTED,
        ] {
            assert!(!inspect(windows::core::HRESULT(code as i32).into()).unwrap());
        }
        assert!(inspect(E_ACCESSDENIED.into()).is_err());
        let unavailable = || Err(E_NOINTERFACE.into());
        assert!(query(point, || Ok(()), unavailable, |_: &(), _| panic!()).is_err());
        assert!(!query(point, || Ok(()), || Ok(()), |_, _| Ok(false)).unwrap());
    }

    #[test]
    fn desktop_change_cancels_even_a_failed_initialization_or_inspection() {
        for fail_init in [true, false] {
            let mut checks = 0;
            let result = query(
                Some(POINT { x: 1, y: 2 }),
                || {
                    checks += 1;
                    if checks == 1 { Ok(()) } else { Err(E_ACCESSDENIED.into()) }
                },
                || if fail_init { Err(E_FAIL.into()) } else { Ok(()) },
                |_, _| Err(E_FAIL.into()),
            );
            assert_eq!(checks, 2);
            assert!(!result.unwrap());
        }
    }

    #[test]
    fn point_requires_a_normal_desktop_before_and_after_inspection() {
        let point = Some(POINT { x: 0, y: 0 });
        let denied = || Err(E_ACCESSDENIED.into());
        assert!(!query(point, denied, || panic!(), |_: &(), _| panic!()).unwrap());
        let mut checks = 0;
        let guard = || {
            checks += 1;
            if checks == 1 { Ok(()) } else { denied() }
        };
        assert!(!query(point, guard, || Ok(()), |_, _| Ok(true)).unwrap());
        assert_eq!(checks, 2);
        assert!(query(point, || Ok(()), || Ok(()), |_, _| Ok(true)).unwrap());
    }
}
