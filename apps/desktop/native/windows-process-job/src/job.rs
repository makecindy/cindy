use std::{ffi::c_void, io, mem::{size_of, zeroed}, os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle}, ptr::{null, null_mut}};
use windows_sys::Win32::{Foundation::{BOOL, HANDLE}, System::{JobObjects::*, Threading::*}};

fn checked(ok: BOOL) -> io::Result<()> {
    if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

fn wide(value: &str) -> io::Result<Vec<u16>> {
    if value.contains('\0') { return Err(io::Error::new(io::ErrorKind::InvalidInput, "Embedded NUL")); }
    Ok(value.encode_utf16().chain([0]).collect())
}

struct Attributes {
    storage: Vec<usize>,
}

impl Attributes {
    fn new() -> io::Result<Self> {
        let mut bytes = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes); }
        if bytes == 0 { return Err(io::Error::last_os_error()); }
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        unsafe { checked(InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), 2, 0, &mut bytes))?; }
        Ok(Self { storage })
    }

    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST { self.storage.as_mut_ptr().cast() }

    fn add(&mut self, attribute: u32, handles: &[HANDLE]) -> io::Result<()> {
        unsafe { checked(UpdateProcThreadAttribute(self.ptr(), 0, attribute as usize, handles.as_ptr().cast(), std::mem::size_of_val(handles), null_mut(), null())) }
    }
}

impl Drop for Attributes {
    fn drop(&mut self) { unsafe { DeleteProcThreadAttributeList(self.ptr()); } }
}

pub struct SpawnCommand {
    application: Vec<u16>,
    command: Vec<u16>,
    cwd: Option<Vec<u16>>,
    environment: Option<Vec<u16>>,
}

impl SpawnCommand {
    pub fn new(application: &str, command: &str, cwd: Option<&str>, env: Option<Vec<String>>) -> io::Result<Self> {
        let environment = env.map(|mut entries| -> io::Result<Vec<u16>> {
            entries.sort_by_cached_key(|entry| entry.to_uppercase());
            let mut block = Vec::new();
            for entry in entries {
                if !entry.contains('=') { return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid environment entry")); }
                block.extend(wide(&entry)?);
            }
            if block.is_empty() { block.push(0); }
            block.push(0);
            Ok(block)
        }).transpose()?;
        Ok(Self { application: wide(application)?, command: wide(command)?, cwd: cwd.map(wide).transpose()?, environment })
    }
}

pub struct JobScope {
    handle: OwnedHandle,
}

pub struct SuspendedProcess {
    process: OwnedHandle,
    thread: OwnedHandle,
    pid: u32,
}

impl SuspendedProcess {
    pub fn resume(self) -> io::Result<(OwnedHandle, u32)> {
        if unsafe { ResumeThread(self.thread.as_raw_handle()) } == u32::MAX {
            return Err(io::Error::last_os_error());
        }
        Ok((self.process, self.pid))
    }
}

impl JobScope {
    pub fn new() -> io::Result<Self> {
        unsafe {
            let raw = CreateJobObjectW(null(), null());
            if raw.is_null() { return Err(io::Error::last_os_error()); }
            let handle = OwnedHandle::from_raw_handle(raw);
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(raw, JobObjectExtendedLimitInformation, (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32) == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self { handle })
        }
    }

    pub fn raw(&self) -> HANDLE { self.handle.as_raw_handle() }

    pub fn spawn(&self, mut command: SpawnCommand, handles: [HANDLE; 3]) -> io::Result<(OwnedHandle, u32)> {
        self.spawn_inner(&mut command, handles, false).map(|(process, thread, pid)| {
            drop(thread);
            (process, pid)
        })
    }

    pub fn spawn_suspended(&self, mut command: SpawnCommand, handles: [HANDLE; 3]) -> io::Result<SuspendedProcess> {
        let (process, thread, pid) = self.spawn_inner(&mut command, handles, true)?;
        Ok(SuspendedProcess { process, thread, pid })
    }

    fn spawn_inner(&self, command: &mut SpawnCommand, handles: [HANDLE; 3], suspended: bool) -> io::Result<(OwnedHandle, OwnedHandle, u32)> {
        unsafe {
            let mut attrs = Attributes::new()?;
            let jobs = [self.raw()];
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
            let flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | if suspended { CREATE_SUSPENDED } else { 0 };
            checked(CreateProcessW(command.application.as_ptr(), command.command.as_mut_ptr(), null(), null(), 1, flags, command.environment.as_ref().map_or(null(), |v| v.as_ptr() as *const c_void), command.cwd.as_ref().map_or(null(), |v| v.as_ptr()), &startup.StartupInfo, &mut info))?;
            let process = OwnedHandle::from_raw_handle(info.hProcess);
            let thread = OwnedHandle::from_raw_handle(info.hThread);
            Ok((process, thread, info.dwProcessId))
        }
    }

    pub fn active_processes(&self) -> io::Result<u32> {
        unsafe {
            let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = zeroed();
            if QueryInformationJobObject(self.raw(), JobObjectBasicAccountingInformation, (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(), size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, null_mut()) == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(accounting.ActiveProcesses)
        }
    }

    pub fn terminate(&self, exit_code: u32) -> io::Result<()> {
        unsafe {
            if TerminateJobObject(self.raw(), exit_code) == 0 { return Err(io::Error::last_os_error()); }
        }
        Ok(())
    }
}
