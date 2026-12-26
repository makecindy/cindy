use napi::{Error, Result};
use napi_derive::napi;
use std::{
    ffi::c_void,
    fs::OpenOptions,
    mem::{size_of, zeroed},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::*,
    System::{JobObjects::*, LibraryLoader::*, SystemServices::JOB_OBJECT_ASSIGN_PROCESS, Threading::*},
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

fn wide(value: &str) -> Result<Vec<u16>> {
    if value.contains('\0') {
        return Err(Error::from_reason("Embedded NUL"));
    }
    Ok(value.encode_utf16().chain([0]).collect())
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

struct Attributes {
    storage: Vec<usize>,
}

impl Attributes {
    fn new() -> Result<Self> {
        let mut bytes = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes); }
        if bytes == 0 { return Err(os_error("Size attribute list")); }
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        unsafe {
            checked(InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), 2, 0, &mut bytes), "InitializeProcThreadAttributeList")?;
        }
        Ok(Self { storage })
    }

    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_mut_ptr().cast()
    }

    fn add(&mut self, attribute: u32, handles: &[HANDLE]) -> Result<()> {
        unsafe {
            checked(UpdateProcThreadAttribute(self.ptr(), 0, attribute as usize, handles.as_ptr().cast(), std::mem::size_of_val(handles), null_mut(), null()), "UpdateProcThreadAttribute")
        }
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.ptr()); }
    }
}

#[napi]
pub struct UtilityJob {
    job: Option<OwnedHandle>,
}

#[napi]
impl UtilityJob {
    #[napi(constructor)]
    pub fn new() -> Result<Self> {
        unsafe {
            let raw = CreateJobObjectW(null(), null());
            if raw.is_null() { return Err(os_error("CreateJobObjectW")); }
            let job = OwnedHandle::from_raw_handle(raw);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            checked(SetInformationJobObject(raw, JobObjectExtendedLimitInformation, (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32), "SetInformationJobObject")?;
            Ok(Self { job: Some(job) })
        }
    }

    #[napi(getter)]
    pub fn handle(&self) -> Result<String> {
        let handle = self.job.as_ref().ok_or_else(|| Error::from_reason("Job released"))?.as_raw_handle();
        Ok(format!("{:x}", handle as usize))
    }

    #[napi]
    pub fn contains_only_process(&self, pid: u32) -> Result<bool> {
        if pid == 0 { return Ok(false); }
        let job = self.job.as_ref().ok_or_else(|| Error::from_reason("Job released"))?.as_raw_handle();
        unsafe {
            let mut list: JOBOBJECT_BASIC_PROCESS_ID_LIST = zeroed();
            checked(QueryInformationJobObject(job, JobObjectBasicProcessIdList, (&mut list as *mut JOBOBJECT_BASIC_PROCESS_ID_LIST).cast(), size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>() as u32, null_mut()), "QueryInformationJobObject (process list)")?;
            Ok(list.NumberOfProcessIdsInList == 1 && list.ProcessIdList[0] == pid as usize)
        }
    }

    #[napi]
    pub fn active_processes(&self) -> Result<u32> {
        let job = self.job.as_ref().ok_or_else(|| Error::from_reason("Job released"))?.as_raw_handle();
        unsafe {
            let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
            checked(QueryInformationJobObject(job, JobObjectBasicAccountingInformation, (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(), size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, null_mut()), "QueryInformationJobObject")?;
            Ok(accounting.ActiveProcesses)
        }
    }

    #[napi]
    pub fn terminate(&self, exit_code: u32) -> Result<()> {
        let job = self.job.as_ref().ok_or_else(|| Error::from_reason("Job released"))?.as_raw_handle();
        unsafe { checked(TerminateJobObject(job, exit_code), "TerminateJobObject") }
    }

    #[napi]
    pub fn release(&mut self) -> Result<bool> {
        if self.job.is_none() { return Ok(true); }
        if self.active_processes()? != 0 { return Ok(false); }
        self.job.take();
        Ok(true)
    }
}

#[napi]
pub struct UtilityJobHost {
    host: Option<OwnedHandle>,
}

#[napi]
impl UtilityJobHost {
    #[napi(constructor)]
    pub fn new(pid: u32) -> Result<Self> {
        if pid == 0 { return Err(Error::from_reason("Invalid host PID")); }
        unsafe {
            let raw = OpenProcess(PROCESS_DUP_HANDLE, 0, pid);
            if raw.is_null() { return Err(os_error("OpenProcess")); }
            Ok(Self { host: Some(OwnedHandle::from_raw_handle(raw)) })
        }
    }

    #[napi]
    pub fn join(&mut self, handle: String) -> Result<()> {
        let host = self.host.take().ok_or_else(|| Error::from_reason("Host handle already used"))?;
        let raw = usize::from_str_radix(&handle, 16).map_err(|_| Error::from_reason("Invalid Job handle"))?;
        if raw == 0 || raw == usize::MAX { return Err(Error::from_reason("Invalid Job handle")); }
        unsafe {
            let mut duplicate = null_mut();
            checked(DuplicateHandle(host.as_raw_handle(), raw as HANDLE, GetCurrentProcess(), &mut duplicate, JOB_OBJECT_ASSIGN_PROCESS, 0, 0), "DuplicateHandle (Job)")?;
            let job = OwnedHandle::from_raw_handle(duplicate);
            checked(AssignProcessToJobObject(job.as_raw_handle(), GetCurrentProcess()), "AssignProcessToJobObject")
        }
    }
}

#[napi]
pub struct ProcessJob {
    job: Option<OwnedHandle>,
    process: Option<OwnedHandle>,
    pid: u32,
}

#[napi]
impl ProcessJob {
    #[napi(constructor)]
    pub fn new(options: JobOptions) -> Result<Self> {
        let application = wide(&options.application)?;
        let mut command = wide(&options.command_line)?;
        let cwd = options.cwd.as_deref().map(wide).transpose()?;
        let environment = options.env.map(|mut entries| -> Result<Vec<u16>> {
            entries.sort_by_cached_key(|entry| entry.to_uppercase());
            let mut block = Vec::new();
            for entry in entries {
                if !entry.contains('=') { return Err(Error::from_reason("Invalid environment entry")); }
                block.extend(wide(&entry)?);
            }
            if block.is_empty() { block.push(0); }
            block.push(0);
            Ok(block)
        }).transpose()?;
        unsafe {
            let raw = CreateJobObjectW(null(), null());
            if raw.is_null() { return Err(os_error("CreateJobObjectW")); }
            let job = OwnedHandle::from_raw_handle(raw);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            checked(SetInformationJobObject(raw, JobObjectExtendedLimitInformation, (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32), "SetInformationJobObject")?;
            let stdin = stream(options.stdin_path.as_deref(), options.stdin_fd, true)?;
            let stdout = stream(options.stdout_path.as_deref(), options.stdout_fd, false)?;
            let stderr = stream(options.stderr_path.as_deref(), options.stderr_fd, false)?;
            let handles = [stdin.as_raw_handle(), stdout.as_raw_handle(), stderr.as_raw_handle()];
            let jobs = [raw];
            let mut attrs = Attributes::new()?;
            attrs.add(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
            attrs.add(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
            let mut startup: STARTUPINFOEXW = zeroed();
            startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = handles[0];
            startup.StartupInfo.hStdOutput = handles[1];
            startup.StartupInfo.hStdError = handles[2];
            startup.lpAttributeList = attrs.ptr();
            let mut info: PROCESS_INFORMATION = zeroed();
            checked(CreateProcessW(application.as_ptr(), command.as_mut_ptr(), null(), null(), 1, EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, environment.as_ref().map_or(null(), |v| v.as_ptr() as *const c_void), cwd.as_ref().map_or(null(), |v| v.as_ptr()), &startup.StartupInfo, &mut info), "CreateProcessW (job list)")?;
            let process = OwnedHandle::from_raw_handle(info.hProcess);
            drop(OwnedHandle::from_raw_handle(info.hThread));
            Ok(Self { job: Some(job), process: Some(process), pid: info.dwProcessId })
        }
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
        let job = self.job.as_ref().ok_or_else(|| Error::from_reason("Job released"))?.as_raw_handle();
        unsafe {
            let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
            checked(QueryInformationJobObject(job, JobObjectBasicAccountingInformation, (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(), size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, null_mut()), "QueryInformationJobObject")?;
            Ok(accounting.ActiveProcesses)
        }
    }

    #[napi]
    pub fn terminate(&self, exit_code: u32) -> Result<()> {
        let job = self.job.as_ref().ok_or_else(|| Error::from_reason("Job released"))?.as_raw_handle();
        unsafe { checked(TerminateJobObject(job, exit_code), "TerminateJobObject") }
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
