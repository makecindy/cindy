#![allow(dead_code)]
use std::{
    io,
    path::{Path, PathBuf},
    ptr,
};
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows_sys::Win32::{
    Foundation::*, Security::*, Storage::FileSystem::*, System::Threading::*,
};
pub type Result<T> = io::Result<T>;
pub fn error() -> io::Error {
    io::Error::last_os_error()
}
pub fn denied<T>() -> Result<T> {
    Err(io::Error::from(io::ErrorKind::PermissionDenied))
}

pub fn system_file(name: &str) -> Result<PathBuf> {
    let mut buffer = vec![0u16; 32_768];
    let length = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) };
    if length == 0 || length as usize >= buffer.len() {
        return Err(error());
    }
    Ok(PathBuf::from(String::from_utf16_lossy(&buffer[..length as usize])).join(name))
}

pub fn read_lock(path: &Path) -> Result<Handle> {
    let handle = Handle::new(unsafe {
        CreateFileW(
            wide(&path.to_string_lossy()).as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ,
            ptr::null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    })?;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle.0, &mut info) } == 0 {
        return Err(error());
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::Error::from_raw_os_error(
            ERROR_REPARSE_TAG_INVALID as i32,
        ));
    }
    Ok(handle)
}

const EXIT_STEP_MASK: u32 = 0xff;

macro_rules! steps {
    ($($variant:ident => $code:literal,)*) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum Step { $($variant,)* }
        impl Step {
            pub fn code(self) -> &'static str {
                match self { $(Step::$variant => $code,)* }
            }
            pub fn from_exit(value: u32) -> Option<Step> {
                const ALL: &[Step] = &[$(Step::$variant,)*];
                (value & EXIT_STEP_MASK)
                    .checked_sub(1)
                    .and_then(|index| ALL.get(index as usize))
                    .copied()
            }
        }
    };
}

steps! {
    Args => "args",
    Service => "service",
    Worker => "worker",
    ProtectedRoot => "protected-root",
    ProtectedOpen => "protected-open",
    ProtectedReparse => "protected-reparse",
    ProtectedOwner => "protected-owner",
    ProtectedAcl => "protected-acl",
    StagePrepare => "stage-prepare",
    StageRead => "stage-read",
    StageWrite => "stage-write",
    StageRemove => "stage-remove",
    StageRecord => "stage-record",
    ScmOpen => "scm-open",
    ServiceCreate => "service-create",
    ServiceStart => "service-start",
    ServiceReady => "service-ready",
    ServiceStop => "service-stop",
    ServiceDelete => "service-delete",
    AuthorizeConnect => "authorize-connect",
    AuthorizeIdentity => "authorize-identity",
    AuthorizeReply => "authorize-reply",
    ClientIdentity => "client-identity",
    ElevateLaunch => "elevate-launch",
    ElevateTimeout => "elevate-timeout",
    ElevateChild => "elevate-child",
    ElevateBootstrap => "elevate-bootstrap",
}

pub struct Failure {
    pub step: Step,
    pub os: i32,
    pub child: Option<Step>,
}
pub type Staged<T> = std::result::Result<T, Failure>;

impl Failure {
    pub fn new(step: Step, os: i32) -> Self {
        Self {
            step,
            os,
            child: None,
        }
    }
    pub fn detail(&self) -> String {
        match self.child {
            Some(child) => format!("{}/{} {}", self.step.code(), child.code(), self.os),
            None => format!("{} {}", self.step.code(), self.os),
        }
    }
    pub fn line(&self) -> String {
        format!("error {}", self.detail())
    }

    pub fn exit_code(&self) -> u32 {
        (((self.os.max(0) as u32) & 0x00ff_ffff) << 8) | (self.step as u32 + 1)
    }

    pub fn from_exit_code(value: u32) -> Option<(Step, i32)> {
        let step = Step::from_exit(value)?;
        Some((step, (value >> 8) as i32))
    }
}

impl std::fmt::Debug for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail())
    }
}

pub trait Stage<T> {
    fn stage(self, step: Step) -> Staged<T>;
}
impl<T> Stage<T> for Result<T> {
    fn stage(self, step: Step) -> Staged<T> {
        self.map_err(|e| Failure::new(step, e.raw_os_error().unwrap_or(0)))
    }
}
pub fn refuse<T>(step: Step) -> Staged<T> {
    Err(Failure::new(step, 0))
}

pub fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn elevated_exit_code_round_trips_step_and_os_error() {
        let failure = Failure::new(Step::StageWrite, 5);
        assert_eq!(
            Failure::from_exit_code(failure.exit_code()),
            Some((Step::StageWrite, 5))
        );
    }

    #[test]
    fn elevated_exit_code_keeps_validation_failures_decodable() {
        let failure = Failure::new(Step::ProtectedRoot, 0);
        assert_eq!(
            Failure::from_exit_code(failure.exit_code()),
            Some((Step::ProtectedRoot, 0))
        );
    }
}
pub struct Handle(pub HANDLE);
unsafe impl Send for Handle {}
impl Handle {
    pub fn new(value: HANDLE) -> Result<Self> {
        if value.is_null() || value == INVALID_HANDLE_VALUE {
            Err(error())
        } else {
            Ok(Self(value))
        }
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}
pub fn process(pid: u32) -> Result<Handle> {
    Handle::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid) })
}
pub fn token(process: HANDLE) -> Result<Handle> {
    let mut token = ptr::null_mut();
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
        return Err(error());
    }
    Handle::new(token)
}
pub fn session(token: HANDLE) -> Result<u32> {
    let mut value = 0u32;
    let mut size = 0;
    if unsafe {
        GetTokenInformation(
            token,
            TokenSessionId,
            (&mut value as *mut u32).cast(),
            4,
            &mut size,
        )
    } == 0
    {
        return Err(error());
    }
    Ok(value)
}
pub fn system(token: HANDLE) -> Result<bool> {
    let mut data = [0usize; 128];
    let mut size = 0;
    if unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            data.as_mut_ptr().cast(),
            std::mem::size_of_val(&data) as u32,
            &mut size,
        )
    } == 0
    {
        return Err(error());
    }
    Ok(unsafe {
        IsWellKnownSid(
            (*(data.as_ptr().cast::<TOKEN_USER>())).User.Sid,
            WinLocalSystemSid,
        ) != 0
    })
}
pub fn image(process: HANDLE) -> Result<std::path::PathBuf> {
    let mut value = vec![0u16; 32768];
    let mut size = value.len() as u32;
    if unsafe { QueryFullProcessImageNameW(process, 0, value.as_mut_ptr(), &mut size) } == 0 {
        return Err(error());
    }
    Ok(std::path::PathBuf::from(String::from_utf16_lossy(
        &value[..size as usize],
    )))
}
