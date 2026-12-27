#[cfg(any(unix, test))]
const UNIX_POLLIN: i16 = 0x0001;

#[cfg(any(unix, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UnixPollOutcome {
    Ready,
    Timeout,
    Retry,
    SleepRemaining,
}

#[cfg(any(unix, test))]
fn classify_unix_poll(rc: i32, interrupted: bool, timeout_ms: u32, fds: &mut [(i32, i16)]) -> UnixPollOutcome {
    if rc == 0 { return UnixPollOutcome::Timeout; }
    if rc < 0 {
        return if interrupted && timeout_ms > 0 { UnixPollOutcome::Retry } else { UnixPollOutcome::SleepRemaining };
    }
    if fds.iter().any(|&(fd, revents)| fd >= 0 && revents & UNIX_POLLIN != 0) {
        return UnixPollOutcome::Ready;
    }
    let mut retired = false;
    for slot in fds.iter_mut() {
        if slot.0 >= 0 && slot.1 != 0 {
            slot.0 = -1;
            retired = true;
        }
    }
    if retired && timeout_ms > 0 && fds.iter().any(|&(fd, _)| fd >= 0) {
        UnixPollOutcome::Retry
    } else {
        UnixPollOutcome::SleepRemaining
    }
}

#[cfg(unix)]
fn sleep_until(deadline: std::time::Instant) {
    if let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now())
        && !remaining.is_zero()
    {
        std::thread::sleep(remaining);
    }
}

#[cfg(unix)]
fn readable_fds(raw_fds: &[i32], timeout_ms: u32) -> bool {
    #[repr(C)] #[derive(Clone, Copy)] struct PollFd { fd: i32, events: i16, revents: i16 }
    #[cfg(target_vendor = "apple")] type Count = std::ffi::c_uint;
    #[cfg(not(target_vendor = "apple"))] type Count = std::ffi::c_ulong;
    unsafe extern "C" { fn poll(fds: *mut PollFd, count: Count, timeout: i32) -> i32; }
    let count = raw_fds.len().min(2);
    if count == 0 {
        if timeout_ms > 0 { std::thread::sleep(std::time::Duration::from_millis(timeout_ms as u64)); }
        return false;
    }
    let mut fds = [PollFd { fd: -1, events: UNIX_POLLIN, revents: 0 }; 2];
    for (slot, &fd) in fds.iter_mut().zip(raw_fds.iter().take(count)) {
        slot.fd = fd;
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms as u64);
    loop {
        if !fds[..count].iter().any(|slot| slot.fd >= 0) {
            sleep_until(deadline);
            return false;
        }
        let wait_ms = if timeout_ms == 0 {
            0
        } else {
            let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else { return false; };
            if remaining.is_zero() { return false; }
            remaining.as_millis().min(i32::MAX as u128).max(1) as i32
        };
        for slot in &mut fds[..count] { slot.revents = 0; }
        let rc = unsafe { poll(fds.as_mut_ptr(), count as Count, wait_ms) };
        let interrupted = rc < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted;
        let mut pairs = [(fds[0].fd, fds[0].revents), (fds[1].fd, fds[1].revents)];
        let outcome = classify_unix_poll(rc, interrupted, timeout_ms, &mut pairs[..count]);
        for i in 0..count { fds[i].fd = pairs[i].0; }
        match outcome {
            UnixPollOutcome::Ready => return true,
            UnixPollOutcome::Timeout => return false,
            UnixPollOutcome::Retry => continue,
            UnixPollOutcome::SleepRemaining => {
                if timeout_ms > 0 { sleep_until(deadline); }
                return false;
            },
        }
    }
}

#[cfg(unix)]
pub(crate) fn readable(sockets: &[&std::net::UdpSocket], timeout_ms: u32) -> bool {
    use std::os::fd::AsRawFd;
    let mut raw = [-1i32; 2];
    let count = sockets.len().min(raw.len());
    for (slot, socket) in raw.iter_mut().zip(sockets.iter().take(count)) {
        *slot = socket.as_raw_fd();
    }
    readable_fds(&raw[..count], timeout_ms)
}

#[cfg(windows)]
pub(crate) use windows::{SocketSignal, readable};

#[cfg(windows)]
mod windows {
    use std::{ffi::c_void, net::UdpSocket, os::windows::io::AsRawSocket, ptr::null, sync::Arc};
    type Handle = *mut c_void;
    const FD_READ: i32 = 0x01;
    const POLLRDNORM: i16 = 0x0100;
    const CREATE_WAITABLE_TIMER_HIGH_RESOLUTION: u32 = 0x02;
    const TIMER_ALL_ACCESS: u32 = 0x001F_0003;
    const WAIT_OBJECT_0: u32 = 0;
    const BACKSTOP_MS: u32 = 32;
    #[repr(C)] #[derive(Clone, Copy)] struct PollFd { fd: usize, events: i16, revents: i16 }
    #[link(name = "ws2_32")] unsafe extern "system" {
        fn WSAPoll(fds: *mut PollFd, count: u32, timeout: i32) -> i32;
        fn WSACreateEvent() -> Handle;
        fn WSAEventSelect(socket: usize, event: Handle, events: i32) -> i32;
        fn WSAResetEvent(event: Handle) -> i32;
        fn WSACloseEvent(event: Handle) -> i32;
    }
    #[link(name = "kernel32")] unsafe extern "system" {
        fn CreateWaitableTimerExW(attributes: *const c_void, name: *const u16, flags: u32, access: u32) -> Handle;
        fn SetWaitableTimer(timer: Handle, due: *const i64, period: i32, routine: *const c_void, argument: *const c_void, resume: i32) -> i32;
        fn CancelWaitableTimer(timer: Handle) -> i32;
        fn WaitForMultipleObjects(count: u32, handles: *const Handle, all: i32, milliseconds: u32) -> u32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    pub(crate) fn readable(sockets: &[&UdpSocket], timeout_ms: u32) -> bool {
        if sockets.is_empty() { return false; }
        let mut fds = [PollFd { fd: 0, events: POLLRDNORM, revents: 0 }; 2];
        let count = sockets.len().min(fds.len());
        for (slot, socket) in fds.iter_mut().zip(sockets.iter().take(count)) {
            slot.fd = socket.as_raw_socket() as usize;
        }
        let rc = unsafe { WSAPoll(fds.as_mut_ptr(), count as u32, timeout_ms.min(i32::MAX as u32) as i32) };
        rc > 0 && fds[..count].iter().any(|fd| fd.revents & POLLRDNORM != 0)
    }
    fn poll(socket: usize, timeout_ms: u32) -> bool {
        let mut fd = PollFd { fd: socket, events: POLLRDNORM, revents: 0 };
        unsafe { WSAPoll(&mut fd, 1, timeout_ms.min(i32::MAX as u32) as i32) > 0 && fd.revents & POLLRDNORM != 0 }
    }

    struct Timer(Handle);
    impl Drop for Timer {
        fn drop(&mut self) { if !self.0.is_null() { unsafe { CloseHandle(self.0); } } }
    }
    thread_local! {
        static TIMER: Timer = Timer(unsafe { CreateWaitableTimerExW(null(), null(), CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS) });
    }

    pub(crate) struct SocketSignal { socket: UdpSocket, event: Handle }
    unsafe impl Send for SocketSignal {}
    unsafe impl Sync for SocketSignal {}
    impl SocketSignal {
        pub(crate) fn new(socket: &UdpSocket) -> Option<Self> {
            let socket = socket.try_clone().ok()?;
            let event = unsafe { WSACreateEvent() };
            if event.is_null() { return None; }
            if unsafe { WSAEventSelect(socket.as_raw_socket() as usize, event, FD_READ) } != 0 {
                unsafe { WSACloseEvent(event); }
                return None;
            }
            Some(Self { socket, event })
        }
        pub(crate) fn wait_many(signals: &[Arc<SocketSignal>], timeout_ms: u32) -> bool {
            if signals.is_empty() { return false; }
            let count = signals.len().min(2);
            let any_ready = || signals[..count].iter().any(|s| poll(s.socket.as_raw_socket() as usize, 0));
            if any_ready() { return true; }
            if timeout_ms == 0 { return false; }
            TIMER.with(|timer| {
                let due = -(i64::from(timeout_ms) * 10_000);
                if timer.0.is_null() || unsafe { SetWaitableTimer(timer.0, &due, 0, null(), null(), 0) } == 0 {
                    let socks: Vec<&UdpSocket> = signals[..count].iter().map(|s| &s.socket).collect();
                    return readable(&socks, timeout_ms);
                }
                let mut handles = [std::ptr::null_mut(); 3];
                for (i, s) in signals[..count].iter().enumerate() { handles[i] = s.event; }
                handles[count] = timer.0;
                let ready = loop {
                    for s in &signals[..count] { unsafe { WSAResetEvent(s.event); } }
                    if any_ready() { break true; }
                    let woken = unsafe {
                        WaitForMultipleObjects((count + 1) as u32, handles.as_ptr(), 0, timeout_ms.saturating_add(BACKSTOP_MS))
                    };
                    if woken >= WAIT_OBJECT_0 + count as u32 { break any_ready(); }
                };
                unsafe { CancelWaitableTimer(timer.0); }
                ready
            })
        }
    }
    impl Drop for SocketSignal {
        fn drop(&mut self) {
            unsafe {
                WSAEventSelect(self.socket.as_raw_socket() as usize, std::ptr::null_mut(), 0);
                WSACloseEvent(self.event);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{UNIX_POLLIN, UnixPollOutcome, classify_unix_poll};

    const POLLERR: i16 = 0x0008;
    const POLLHUP: i16 = 0x0010;
    const POLLNVAL: i16 = 0x0020;

    #[test]
    fn classify_unix_poll_handles_errors_without_spinning() {
        let mut single_err = [(7, POLLERR)];
        assert_eq!(classify_unix_poll(1, false, 100, &mut single_err), UnixPollOutcome::SleepRemaining);
        assert_eq!(single_err[0].0, -1);

        let mut single_nval = [(9, POLLNVAL)];
        assert_eq!(classify_unix_poll(1, false, 100, &mut single_nval), UnixPollOutcome::SleepRemaining);
        assert_eq!(single_nval[0].0, -1);

        let mut mixed = [(7, 0), (8, POLLHUP)];
        assert_eq!(classify_unix_poll(1, false, 100, &mut mixed), UnixPollOutcome::Retry);
        assert_eq!(mixed[0].0, 7);
        assert_eq!(mixed[1].0, -1);

        let mut both_err = [(7, POLLERR), (8, POLLNVAL)];
        assert_eq!(classify_unix_poll(2, false, 100, &mut both_err), UnixPollOutcome::SleepRemaining);
        assert_eq!(both_err, [(-1, POLLERR), (-1, POLLNVAL)]);

        let mut ready_with_err = [(7, UNIX_POLLIN | POLLERR)];
        assert_eq!(classify_unix_poll(1, false, 100, &mut ready_with_err), UnixPollOutcome::Ready);

        let mut spurious = [(7, 0)];
        assert_eq!(classify_unix_poll(1, false, 100, &mut spurious), UnixPollOutcome::SleepRemaining);

        let mut eintr = [(7, 0)];
        assert_eq!(classify_unix_poll(-1, true, 100, &mut eintr), UnixPollOutcome::Retry);
        assert_eq!(classify_unix_poll(-1, false, 100, &mut eintr), UnixPollOutcome::SleepRemaining);
        assert_eq!(classify_unix_poll(-1, true, 0, &mut eintr), UnixPollOutcome::SleepRemaining);
        assert_eq!(classify_unix_poll(0, false, 100, &mut eintr), UnixPollOutcome::Timeout);
    }

    #[cfg(unix)]
    #[test]
    fn readable_fds_sleeps_on_invalid_fd_and_still_wakes_for_healthy_sibling() {
        use std::{net::UdpSocket, os::fd::AsRawFd, time::{Duration, Instant}};
        use super::readable_fds;

        const INVALID_FD: i32 = i32::MAX;

        let start = Instant::now();
        assert!(!readable_fds(&[INVALID_FD], 40));
        assert!(start.elapsed() >= Duration::from_millis(25));

        let zero_start = Instant::now();
        assert!(!readable_fds(&[INVALID_FD], 0));
        assert!(zero_start.elapsed() < Duration::from_millis(25));

        let receiver = UdpSocket::bind("127.0.0.1:0").unwrap();
        assert_ne!(INVALID_FD, receiver.as_raw_fd());
        let sender = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = receiver.local_addr().unwrap();
        let wake_thread = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(15));
            let _ = sender.send_to(b"ping", addr);
        });
        let wake_start = Instant::now();
        assert!(readable_fds(&[INVALID_FD, receiver.as_raw_fd()], 500));
        assert!(wake_start.elapsed() < Duration::from_millis(250));
        wake_thread.join().unwrap();
    }
}
