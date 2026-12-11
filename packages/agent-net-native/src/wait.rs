#[cfg(unix)]
pub(crate) fn readable(sockets: &[&std::net::UdpSocket], timeout_ms: u32) -> bool {
    use std::os::fd::AsRawFd;
    #[repr(C)] #[derive(Clone, Copy)] struct PollFd { fd: i32, events: i16, revents: i16 }
    #[cfg(target_vendor = "apple")] type Count = std::ffi::c_uint;
    #[cfg(not(target_vendor = "apple"))] type Count = std::ffi::c_ulong;
    const POLLIN: i16 = 0x0001;
    unsafe extern "C" { fn poll(fds: *mut PollFd, count: Count, timeout: i32) -> i32; }
    if sockets.is_empty() { return false; }
    let mut fds = [PollFd { fd: -1, events: POLLIN, revents: 0 }; 2];
    let count = sockets.len().min(fds.len());
    for (slot, socket) in fds.iter_mut().zip(sockets.iter().take(count)) {
        slot.fd = socket.as_raw_fd();
    }
    let rc = unsafe { poll(fds.as_mut_ptr(), count as Count, timeout_ms.min(i32::MAX as u32) as i32) };
    rc > 0 && fds[..count].iter().any(|fd| fd.revents & POLLIN != 0)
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
