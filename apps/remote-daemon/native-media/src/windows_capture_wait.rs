use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null;
use std::time::{Duration, Instant};
use windows_sys::Win32::{
    Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::{
        CreateEventW, CreateWaitableTimerExW, SetEvent, SetWaitableTimer, WaitForMultipleObjects,
        CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, SYNCHRONIZATION_SYNCHRONIZE, TIMER_MODIFY_STATE,
    },
};

fn guard_timeout_ms(remaining: Duration) -> Option<u32> {
    u32::try_from(remaining.as_millis()).ok()?.checked_add(2)
}

pub(crate) struct CaptureWait {
    signal: OwnedHandle,
    timer: OwnedHandle,
}

impl CaptureWait {
    pub(crate) fn new() -> Option<Self> {
        let timer = unsafe {
            CreateWaitableTimerExW(
                null(),
                null(),
                CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                SYNCHRONIZATION_SYNCHRONIZE | TIMER_MODIFY_STATE,
            )
        };
        if timer.is_null() {
            return None;
        }
        let timer = unsafe { OwnedHandle::from_raw_handle(timer) };
        let signal = unsafe { CreateEventW(null(), 0, 0, null()) };
        if signal.is_null() {
            return None;
        }
        Some(Self {
            signal: unsafe { OwnedHandle::from_raw_handle(signal) },
            timer,
        })
    }

    pub(crate) fn wake(&self) {
        unsafe { SetEvent(self.signal.as_raw_handle()) };
    }

    pub(crate) fn wait_until(&self, deadline: Instant) -> Option<bool> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Some(false);
        }
        let due = -i64::try_from(remaining.as_nanos().div_ceil(100)).ok()?;
        let handles: [HANDLE; 2] = [self.signal.as_raw_handle(), self.timer.as_raw_handle()];
        let limit = guard_timeout_ms(remaining)?;
        if unsafe { SetWaitableTimer(handles[1], &due, 0, None, null(), 0) } == 0 {
            return None;
        }
        match unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, limit) } {
            WAIT_OBJECT_0 => Some(true),
            WAIT_TIMEOUT => Some(false),
            event if event == WAIT_OBJECT_0 + 1 => Some(false),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_capture_wait_keeps_a_full_millisecond_of_guard_after_truncation() {
        for micros in [1, 999, 1_000, 16_667, 29_999, 30_000, 33_333] {
            let remaining = Duration::from_micros(micros);
            let timeout = Duration::from_millis(guard_timeout_ms(remaining).unwrap().into());
            let slack = timeout - remaining;
            assert!(slack >= Duration::from_millis(1) && slack <= Duration::from_millis(2));
        }
        assert_eq!(guard_timeout_ms(Duration::MAX), None);
    }

    #[test]
    fn windows_capture_wait_consumes_a_signal_once_and_rearms_after_expiry() {
        let wait = CaptureWait::new().expect("high resolution timer");
        wait.wake();
        assert_eq!(
            wait.wait_until(Instant::now() + Duration::from_secs(1)),
            Some(true)
        );
        assert_eq!(
            wait.wait_until(Instant::now() + Duration::from_millis(5)),
            Some(false)
        );
        assert_eq!(wait.wait_until(Instant::now()), Some(false));
        std::thread::scope(|scope| {
            let receiver = scope.spawn(|| wait.wait_until(Instant::now() + Duration::from_secs(2)));
            std::thread::sleep(Duration::from_millis(5));
            wait.wake();
            assert_eq!(receiver.join().unwrap(), Some(true));
        });
    }
}
