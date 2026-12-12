mod job;

use job::{JobScope, SpawnCommand};
use napi::{Error, Result};
use napi_derive::napi;
use std::{
    fs::OpenOptions,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::*,
    System::{LibraryLoader::*, Threading::*},
};

#[napi(object)]
pub struct JobOptions {
    pub application: String,
    pub command_line: String,
    pub cwd: Option<String>,
    pub env: Option<Vec<String>>,
    pub stdin_path: Option<String>,
    pub stdout_path: Option<String>,
    pub stderr_path: Option<String>,
    pub stdin_fd: Option<i32>,
    pub stdout_fd: Option<i32>,
    pub stderr_fd: Option<i32>,
}

fn os_error(operation: &str) -> Error {
    Error::from_reason(format!("{operation}: {}", std::io::Error::last_os_error()))
}

fn checked(ok: BOOL, operation: &str) -> Result<()> {
    if ok == 0 { Err(os_error(operation)) } else { Ok(()) }
}

fn duplicate_stream_handle(raw: HANDLE) -> Result<OwnedHandle> {
    let mut handle = null_mut();
    unsafe {
        let current = GetCurrentProcess();
        checked(DuplicateHandle(current, raw, current, &mut handle, 0, 1, DUPLICATE_SAME_ACCESS), "DuplicateHandle")?;
        Ok(OwnedHandle::from_raw_handle(handle))
    }
}

fn fd_stream(fd: i32) -> Result<OwnedHandle> {
    if fd < 0 { return Err(Error::from_reason("Invalid stdio fd")); }
    unsafe {
        let module = GetModuleHandleW(null());
        if module.is_null() { return Err(os_error("GetModuleHandleW")); }
        let symbol = GetProcAddress(module, b"uv_get_osfhandle\0".as_ptr())
            .ok_or_else(|| Error::from_reason("Host does not export uv_get_osfhandle"))?;
        let get_handle: unsafe extern "C" fn(i32) -> HANDLE = std::mem::transmute(symbol);
        let raw = get_handle(fd);
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            return Err(Error::from_reason("Invalid stdio fd"));
        }
        duplicate_stream_handle(raw)
    }
}

fn stream(path: Option<&str>, fd: Option<i32>, input: bool) -> Result<OwnedHandle> {
    if let Some(fd) = fd {
        if path.is_some() { return Err(Error::from_reason("Specify stdio fd or path, not both")); }
        return fd_stream(fd);
    }
    let file = OpenOptions::new().read(input).write(!input)
        .open(path.unwrap_or("NUL"))
        .map_err(|e| Error::from_reason(format!("Open stdio: {e}")))?;
    duplicate_stream_handle(file.as_raw_handle())
}

#[napi]
pub struct ProcessJob {
    job: Option<JobScope>,
    process: Option<OwnedHandle>,
    pid: u32,
}

#[napi]
impl ProcessJob {
    #[napi(constructor)]
    pub fn new(options: JobOptions) -> Result<Self> {
        let command = SpawnCommand::new(&options.application, &options.command_line, options.cwd.as_deref(), options.env)
            .map_err(|error| Error::from_reason(format!("Prepare process: {error}")))?;
        let job = JobScope::new().map_err(|error| Error::from_reason(format!("Create job: {error}")))?;
        let stdin = stream(options.stdin_path.as_deref(), options.stdin_fd, true)?;
        let stdout = stream(options.stdout_path.as_deref(), options.stdout_fd, false)?;
        let stderr = stream(options.stderr_path.as_deref(), options.stderr_fd, false)?;
        let handles = [stdin.as_raw_handle(), stdout.as_raw_handle(), stderr.as_raw_handle()];
        let (process, pid) = job.spawn(command, handles)
            .map_err(|error| Error::from_reason(format!("CreateProcessW (job list): {error}")))?;
        Ok(Self { job: Some(job), process: Some(process), pid })
    }

    #[napi(getter)]
    pub fn pid(&self) -> u32 { self.pid }

    #[napi]
    pub fn exit_code(&self) -> Result<Option<u32>> {
        let process = self.process.as_ref().ok_or_else(|| Error::from_reason("Job released"))?.as_raw_handle();
        unsafe {
            match WaitForSingleObject(process, 0) {
                WAIT_TIMEOUT => Ok(None),
                WAIT_OBJECT_0 => {
                    let mut code = 0;
                    checked(GetExitCodeProcess(process, &mut code), "GetExitCodeProcess")?;
                    Ok(Some(code))
                }
                _ => Err(os_error("WaitForSingleObject")),
            }
        }
    }

    #[napi]
    pub fn active_processes(&self) -> Result<u32> {
        self.job.as_ref().ok_or_else(|| Error::from_reason("Job released"))?
            .active_processes().map_err(|error| Error::from_reason(format!("QueryInformationJobObject: {error}")))
    }

    #[napi]
    pub fn terminate(&self, exit_code: u32) -> Result<()> {
        self.job.as_ref().ok_or_else(|| Error::from_reason("Job released"))?
            .terminate(exit_code).map_err(|error| Error::from_reason(format!("TerminateJobObject: {error}")))
    }

    #[napi]
    pub fn release(&mut self) -> Result<bool> {
        if self.job.is_none() { return Ok(true); }
        if self.active_processes()? != 0 { return Ok(false); }
        self.process.take();
        self.job.take();
        Ok(true)
    }
}
