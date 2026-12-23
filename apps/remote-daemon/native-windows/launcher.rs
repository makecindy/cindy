#![windows_subsystem = "windows"]

mod menu;

use std::ffi::OsString;
use std::fs::OpenOptions;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::time::Duration;
use std::{env, mem, process, ptr};

use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetCurrentProcess, GetExitCodeProcess, ResumeThread, TerminateProcess,
    WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, INFINITE, PROCESS_INFORMATION,
    STARTF_USESTDHANDLES, STARTUPINFOW,
};

const MAX_RESTARTS: usize = 999;
const RESTART_INTERVAL: Duration = Duration::from_secs(60);

fn process_tree() -> Option<OwnedHandle> {
    unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() {
            return None;
        }
        let job = OwnedHandle::from_raw_handle(job);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            mem::size_of_val(&limits) as u32,
        ) == 0
        {
            return None;
        }
        Some(job)
    }
}

fn supervisor_command(args: &[OsString]) -> Option<Vec<u16>> {
    let mut line = Vec::new();
    for arg in args {
        if !line.is_empty() {
            line.push(b' ' as u16);
        }
        let quote = b'"' as u16;
        let slash = b'\\' as u16;
        line.push(quote);
        let start = line.len();
        line.extend(arg.encode_wide());
        if line[start..].contains(&quote) {
            return None;
        }
        let trailing = line.iter().rev().take_while(|&&c| c == slash).count();
        line.resize(line.len() + trailing, slash);
        line.push(quote);
    }
    line.push(0);
    Some(line)
}

fn run_supervisor(args: &[OsString]) -> Option<i32> {
    let attempt = process_tree()?;
    let executable: Vec<_> = args[0].encode_wide().chain([0]).collect();
    let mut command = supervisor_command(args)?;
    let nul = OpenOptions::new().read(true).write(true).open("NUL").ok()?;
    unsafe {
        let io = nul.as_raw_handle();
        if SetHandleInformation(io, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) == 0 {
            return None;
        }
        let mut startup: STARTUPINFOW = mem::zeroed();
        startup.cb = mem::size_of_val(&startup) as u32;
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = io;
        startup.hStdOutput = io;
        startup.hStdError = io;
        let mut info: PROCESS_INFORMATION = mem::zeroed();
        if CreateProcessW(
            executable.as_ptr(),
            command.as_mut_ptr(),
            ptr::null(),
            ptr::null(),
            1,
            CREATE_NO_WINDOW | CREATE_SUSPENDED,
            ptr::null(),
            ptr::null(),
            &startup,
            &mut info,
        ) == 0
        {
            return None;
        }
        let child = OwnedHandle::from_raw_handle(info.hProcess);
        let thread = OwnedHandle::from_raw_handle(info.hThread);
        if AssignProcessToJobObject(attempt.as_raw_handle(), child.as_raw_handle()) == 0
            || ResumeThread(thread.as_raw_handle()) == u32::MAX
        {
            TerminateProcess(child.as_raw_handle(), 1);
            return None;
        }
        let mut code = 0;
        if WaitForSingleObject(child.as_raw_handle(), INFINITE) != WAIT_OBJECT_0
            || GetExitCodeProcess(child.as_raw_handle(), &mut code) == 0
        {
            return None;
        }
        Some(code as i32)
    }
}

fn keep_alive(
    mut run: impl FnMut() -> i32,
    mut wait: impl FnMut(Duration),
    can_restart: impl Fn() -> bool,
) -> i32 {
    let mut code = run();
    for _ in 0..MAX_RESTARTS {
        if code == 0 || !can_restart() {
            return 0;
        }
        wait(RESTART_INTERVAL);
        if !can_restart() {
            return 0;
        }
        code = run();
    }
    code
}

fn main() {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() == 1 && args[0] == "--desktop-menu" {
        menu::run();
        return;
    }
    if args.len() != 5
        || !Path::new(&args[0]).is_absolute()
        || args[2] != "supervise"
        || args[3] != "--root"
        || Path::new(&args[1]) != Path::new(&args[4]).join("state").join("supervisor.mjs")
    {
        process::exit(2);
    }
    let Some(task) = process_tree() else {
        process::exit(1);
    };
    if unsafe { AssignProcessToJobObject(task.as_raw_handle(), GetCurrentProcess()) } == 0 {
        process::exit(1);
    }
    let state = Path::new(&args[4]).join("state");
    let grant = state.join("grant.json");
    let stop = state.join("stop-requested");
    let run = || run_supervisor(&args).unwrap_or(1);
    if !grant.is_file() {
        process::exit(run());
    }
    process::exit(keep_alive(run, std::thread::sleep, || {
        grant.is_file() && matches!(stop.try_exists(), Ok(false))
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn quotes_windows_paths_and_rejects_embedded_quotes() {
        let args = [
            OsString::from(r"C:\Program Files\node.exe"),
            OsString::from(r"C:\远程 O'Connor\"),
        ];
        let line = supervisor_command(&args).unwrap();
        assert_eq!(
            String::from_utf16(&line).unwrap(),
            "\"C:\\Program Files\\node.exe\" \"C:\\远程 O'Connor\\\\\"\0"
        );
        assert!(supervisor_command(&[OsString::from("bad\"path")]).is_none());
    }

    #[test]
    fn retries_failures_at_one_minute_intervals_until_clean_exit() {
        let mut codes = [37, 1, 0].into_iter();
        let mut waits = Vec::new();
        let code = keep_alive(|| codes.next().unwrap(), |d| waits.push(d), || true);
        assert_eq!(code, 0);
        assert_eq!(waits, [Duration::from_secs(60); 2]);
    }

    #[test]
    fn does_not_relaunch_after_standby_was_disabled_during_backoff() {
        let enabled = Cell::new(true);
        let mut launches = 0;
        let code = keep_alive(
            || {
                launches += 1;
                37
            },
            |_| enabled.set(false),
            || enabled.get(),
        );
        assert_eq!(launches, 1);
        assert_eq!(code, 0);
    }

    #[test]
    fn returns_the_last_failure_after_999_restarts() {
        let mut launches = 0;
        let code = keep_alive(
            || {
                launches += 1;
                37
            },
            |_| {},
            || true,
        );
        assert_eq!(launches, 1000);
        assert_eq!(code, 37);
    }
}
