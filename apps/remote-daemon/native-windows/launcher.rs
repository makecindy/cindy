#![windows_subsystem = "windows"]

use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{self, Command, Stdio};
use std::{env, mem, ptr};

use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, CREATE_NO_WINDOW};

fn bind_process_tree() {
    unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if job.is_null()
            || SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                mem::size_of_val(&limits) as u32,
            ) == 0
            || AssignProcessToJobObject(job, GetCurrentProcess()) == 0
        {
            process::exit(1);
        }
    }
}

fn main() {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() != 5
        || !Path::new(&args[0]).is_absolute()
        || args[2] != "supervise"
        || args[3] != "--root"
        || Path::new(&args[1]) != Path::new(&args[4]).join("state").join("supervisor.mjs")
    {
        process::exit(2);
    }
    bind_process_tree();
    let status = Command::new(&args[0])
        .args(&args[1..])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    process::exit(status.ok().and_then(|s| s.code()).unwrap_or(1));
}
