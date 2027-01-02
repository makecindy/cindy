use napi::{Error, Result};
use napi_derive::napi;

extern "C" {
    fn setpgid(pid: i32, pgid: i32) -> i32;
    fn getpid() -> i32;
    fn getpgrp() -> i32;
    fn kill(pid: i32, signal: i32) -> i32;
}

#[napi]
pub fn create_process_group() -> Result<u32> {
    if unsafe { setpgid(0, 0) } != 0 {
        return Err(Error::from_reason(format!("setpgid: {}", std::io::Error::last_os_error())));
    }
    let pid = unsafe { getpid() };
    if pid <= 1 || unsafe { getpgrp() } != pid {
        return Err(Error::from_reason("Invalid process group"));
    }
    Ok(pid as u32)
}

#[napi]
pub fn join_process_group(pgid: u32) -> Result<u32> {
    if pgid <= 1 || pgid > i32::MAX as u32 || unsafe { setpgid(0, pgid as i32) } != 0 || unsafe { getpgrp() } != pgid as i32 {
        return Err(Error::from_reason(format!("join process group: {}", std::io::Error::last_os_error())));
    }
    Ok(unsafe { getpid() } as u32)
}

#[napi]
pub fn kill_own_process_group() -> Result<()> {
    let pgid = unsafe { getpgrp() };
    if pgid <= 1 || pgid != unsafe { getpid() } {
        return Err(Error::from_reason("Invalid process group"));
    }
    if unsafe { kill(-pgid, 9) } != 0 {
        return Err(Error::from_reason(format!("kill: {}", std::io::Error::last_os_error())));
    }
    Ok(())
}
